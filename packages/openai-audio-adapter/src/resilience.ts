import { AudioAdapterError, type RateLimiterOptions, type RetryOptions } from './types.ts';

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sanitizeSecretText(input: string, secrets: string[]): string {
  let out = input.slice(0, 500);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.replaceAll(secret, '[redacted]');
    }
  }
  return out.replace(/sk-[A-Za-z0-9_-]{12,}/g, '[redacted-key]');
}

export function parseRetryAfterMs(headerValue: string | null, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(Math.round(secs * 1000), 60_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - nowMs), 60_000);
  }
  return undefined;
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function isRetryableError(err: unknown): boolean {
  if (err instanceof AudioAdapterError) {
    return err.retryable;
  }
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
    const msg = err.message.toLowerCase();
    return (
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('eai_again') ||
      msg.includes('socket hang up') ||
      msg.includes('fetch failed')
    );
  }
  return false;
}

export async function withRetry<T>(
  operation: (signal: AbortSignal, attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 200);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 5_000);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const provider = options.provider ?? 'unknown';

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted) {
      throw new AudioAdapterError(`Audio request cancelled before attempt ${attempt + 1}.`, {
        code: 'aborted',
        provider,
        retryable: false,
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = (): void => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      return await operation(controller.signal, attempt);
    } catch (err) {
      lastError = err;
      if (options.signal?.aborted) {
        throw new AudioAdapterError('Audio request cancelled by caller.', {
          code: 'aborted',
          provider,
          retryable: false,
          cause: err,
        });
      }
      if (!isRetryableError(err) || attempt >= maxRetries) {
        throw err;
      }

      const retryAfterMs = err instanceof AudioAdapterError ? err.retryAfterMs : undefined;
      const exp = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
      const jitter = Math.round(exp * 0.25 * random());
      const delay = retryAfterMs !== undefined ? Math.min(retryAfterMs, maxDelayMs) : Math.min(exp + jitter, maxDelayMs);
      await sleep(delay);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new AudioAdapterError(`Audio request failed after ${maxRetries + 1} attempts.`, {
        code: 'retry_exhausted',
        provider,
        retryable: false,
      });
}

/**
 * Sliding-window RPM rate limiter paired with a bounded concurrency slot pool.
 * Safe for concurrent callers sharing a single adapter instance.
 */
export class AudioRateLimiter {
  private readonly requestsPerMinute: number;
  private readonly maxConcurrent: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timestamps: number[] = [];
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(options: RateLimiterOptions) {
    if (!Number.isFinite(options.requestsPerMinute) || options.requestsPerMinute <= 0) {
      throw new Error('requestsPerMinute must be a positive finite number.');
    }
    this.requestsPerMinute = Math.floor(options.requestsPerMinute);
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 4));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  get activeCount(): number {
    return this.active;
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    while (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('Aborted while waiting for concurrency slot.'));
          return;
        }
        const onWake = (): void => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = (): void => {
          const idx = this.waiters.indexOf(onWake);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(new Error('Aborted while waiting for concurrency slot.'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(onWake);
      });
    }

    this.active++;
    try {
      while (true) {
        if (signal?.aborted) {
          throw new Error('Aborted while waiting for RPM window.');
        }
        const nowMs = this.now();
        const windowStart = nowMs - 60_000;
        while (this.timestamps.length > 0 && (this.timestamps[0] ?? 0) <= windowStart) {
          this.timestamps.shift();
        }
        if (this.timestamps.length < this.requestsPerMinute) {
          this.timestamps.push(nowMs);
          return;
        }
        const oldest = this.timestamps[0] ?? nowMs;
        const waitMs = Math.max(1, oldest + 60_000 - nowMs);
        await this.sleep(waitMs);
      }
    } catch (err) {
      this.release();
      throw err;
    }
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}
