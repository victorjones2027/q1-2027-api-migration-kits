import {
  ShopifyOAuthError,
  type BatchMigrationEntry,
  type BatchMigrationResultItem,
  type BatchMigrationSummary,
  type FetchLike,
  type MigrateToExpiringTokenOptions,
  type ShopTokenRecord,
  type ShopifyTokenResponse,
} from './types.ts';

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const OFFLINE_TOKEN_TYPE = 'urn:shopify:params:oauth:token-type:offline-access-token';

const MYSHOPIFY_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.myshopify\.com$/;
const DEFAULT_TIMEOUT_MS = 10_000;

export function normalizeShopDomain(input: string): string {
  const trimmed = input.trim().toLowerCase();
  const withoutProtocol = trimmed.replace(/^https?:\/\//, '');
  const host = withoutProtocol.split('/')[0]?.split('?')[0]?.split('#')[0] ?? '';

  if (!MYSHOPIFY_DOMAIN_RE.test(host)) {
    throw new ShopifyOAuthError(
      `Invalid Shopify domain "${host || '(empty)'}". Expected "<store>.myshopify.com".`,
      { code: 'INVALID_SHOP_DOMAIN', shop: host || trimmed, retryable: false, requiresReauth: false },
    );
  }
  return host;
}

export function redactSecret(value: string | null | undefined): string {
  if (!value) return '[empty]';
  if (value.length <= 8) return '[redacted]';
  return `${value.slice(0, 4)}***${value.slice(-2)}`;
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), 60_000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - nowMs;
    return delta > 0 ? Math.min(delta, 60_000) : 0;
  }
  return undefined;
}

export function sanitizeOAuthErrorText(rawText: string, secrets: string[]): string {
  let text = rawText.slice(0, 500);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      text = text.replaceAll(secret, '[redacted]');
    }
  }
  return text.replace(/shp(?:at|rt|ua|ss)_[A-Za-z0-9_-]+/g, '[redacted-token]');
}

export function buildOAuthErrorFromResponse(
  shop: string,
  status: number,
  bodyText: string,
  retryAfterHeader: string | null,
  nowMs: number,
  secrets: string[],
  context: 'exchange' | 'refresh',
): ShopifyOAuthError {
  let oauthErrorCode = '';
  let description = '';

  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown; error_description?: unknown };
    if (typeof parsed.error === 'string') oauthErrorCode = parsed.error.trim().toLowerCase();
    if (typeof parsed.error_description === 'string') description = parsed.error_description.trim();
  } catch {
    description = bodyText.trim();
  }

  const safeDesc = sanitizeOAuthErrorText(description || bodyText, secrets);
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs);

  const isInvalidGrant =
    oauthErrorCode === 'invalid_grant' ||
    oauthErrorCode === 'invalid_token' ||
    oauthErrorCode === 'refresh_token_expired' ||
    (status === 401 && oauthErrorCode !== 'invalid_client');

  if (isInvalidGrant) {
    return new ShopifyOAuthError(
      `Shopify OAuth ${context} requires merchant re-authentication for ${shop} (${oauthErrorCode || `HTTP ${status}`}).`,
      {
        code: oauthErrorCode || 'invalid_grant',
        shop,
        status,
        retryable: false,
        requiresReauth: true,
      },
    );
  }

  if (oauthErrorCode === 'invalid_client' || status === 403) {
    return new ShopifyOAuthError(
      `Shopify OAuth ${context} rejected client credentials or permissions for ${shop} (${oauthErrorCode || `HTTP ${status}`}). ${safeDesc}`.trim(),
      {
        code: oauthErrorCode || `http_${status}`,
        shop,
        status,
        retryable: false,
        requiresReauth: false,
      },
    );
  }

  const retryable = status === 429 || status === 408 || status >= 500;
  return new ShopifyOAuthError(
    `Shopify OAuth ${context} failed for ${shop} with HTTP ${status}${oauthErrorCode ? ` (${oauthErrorCode})` : ''}. ${safeDesc}`.trim(),
    {
      code: oauthErrorCode || `http_${status}`,
      shop,
      status,
      retryable,
      requiresReauth: false,
      retryAfterMs,
    },
  );
}

export async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  shop: string,
  secrets: string[],
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const message = err instanceof Error ? sanitizeOAuthErrorText(err.message, secrets) : 'Network failure';
    throw new ShopifyOAuthError(
      isAbort
        ? `Shopify OAuth request timed out after ${timeoutMs}ms for ${shop}.`
        : `Shopify OAuth network error for ${shop}: ${message}`,
      {
        code: isAbort ? 'timeout' : 'network_error',
        shop,
        retryable: true,
        requiresReauth: false,
        cause: err,
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

export function validateExpiringTokenPayload(
  payload: ShopifyTokenResponse,
  shop: string,
  nowMs: number,
  fallbackScope: string,
  previous?: ShopTokenRecord | null,
): ShopTokenRecord {
  if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) {
    throw new ShopifyOAuthError(
      `Shopify OAuth response missing access_token for ${shop}.`,
      { code: 'invalid_response', shop, retryable: false, requiresReauth: false },
    );
  }

  if (typeof payload.refresh_token !== 'string' || payload.refresh_token.length === 0) {
    throw new ShopifyOAuthError(
      `Shopify OAuth response missing refresh_token for ${shop}. Ensure expiring=1 is supported and enabled.`,
      { code: 'missing_refresh_token', shop, retryable: false, requiresReauth: false },
    );
  }

  if (typeof payload.expires_in !== 'number' || !Number.isFinite(payload.expires_in) || payload.expires_in <= 0) {
    throw new ShopifyOAuthError(
      `Shopify OAuth response missing valid expires_in for ${shop}.`,
      { code: 'invalid_expires_in', shop, retryable: false, requiresReauth: false },
    );
  }

  const refreshExpiresIn =
    typeof payload.refresh_token_expires_in === 'number' &&
    Number.isFinite(payload.refresh_token_expires_in) &&
    payload.refresh_token_expires_in > 0
      ? payload.refresh_token_expires_in
      : null;

  return {
    shop,
    tokenType: 'expiring',
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    scope: typeof payload.scope === 'string' && payload.scope.length > 0 ? payload.scope : fallbackScope,
    accessTokenExpiresAt: nowMs + Math.round(payload.expires_in * 1000),
    refreshTokenExpiresAt: refreshExpiresIn !== null ? nowMs + Math.round(refreshExpiresIn * 1000) : null,
    status: 'active',
    version: (previous?.version ?? 0) + 1,
    lastRotatedAt: nowMs,
    lastErrorCode: null,
    lastErrorAt: null,
    createdAt: previous?.createdAt ?? nowMs,
    updatedAt: nowMs,
  };
}

/**
 * Converts a legacy non-expiring Shopify offline access token into an expiring
 * offline access token pair via RFC 8693 token exchange with `expiring=1`.
 *
 * IMPORTANT: A successful exchange permanently invalidates the legacy token
 * for Admin API requests. Pass `store` whenever possible so the new token pair
 * is persisted immediately.
 */
export async function migrateToExpiringToken(
  options: MigrateToExpiringTokenOptions,
): Promise<ShopTokenRecord> {
  const shop = normalizeShopDomain(options.shop);
  const clientId = options.clientId.trim();
  const clientSecret = options.clientSecret.trim();
  const subjectToken = options.subjectToken.trim();

  if (!clientId || !clientSecret || !subjectToken) {
    throw new ShopifyOAuthError(
      'clientId, clientSecret, and subjectToken are required for token exchange migration.',
      { code: 'INVALID_ARGUMENTS', shop, retryable: false, requiresReauth: false },
    );
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const nowMs = now();

  const body = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT,
    client_id: clientId,
    client_secret: clientSecret,
    subject_token: subjectToken,
    subject_token_type: OFFLINE_TOKEN_TYPE,
    requested_token_type: OFFLINE_TOKEN_TYPE,
    expiring: '1',
  });

  const secrets = [clientSecret, subjectToken];
  const response = await fetchWithTimeout(
    fetchImpl,
    `https://${shop}/admin/oauth/access_token`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
    },
    timeoutMs,
    shop,
    secrets,
  );

  const rawText = await response.text();
  if (!response.ok) {
    throw buildOAuthErrorFromResponse(
      shop,
      response.status,
      rawText,
      response.headers.get('retry-after'),
      nowMs,
      secrets,
      'exchange',
    );
  }

  let payload: ShopifyTokenResponse;
  try {
    payload = JSON.parse(rawText) as ShopifyTokenResponse;
  } catch (err) {
    throw new ShopifyOAuthError(
      `Shopify OAuth exchange returned invalid JSON for ${shop}.`,
      { code: 'invalid_json', shop, status: response.status, retryable: false, requiresReauth: false, cause: err },
    );
  }

  const record = validateExpiringTokenPayload(
    payload,
    shop,
    now(),
    options.scopeFallback ?? options.existingRecord?.scope ?? '',
    options.existingRecord ?? null,
  );

  if (options.store) {
    await options.store.upsert(record);
    if (options.store.recordEvent) {
      await options.store.recordEvent({
        shop,
        eventType: 'legacy_migrated',
        detail: `expires_in=${payload.expires_in}`,
        createdAt: record.updatedAt,
      });
    }
  }

  return record;
}

/**
 * Safely migrates a batch of legacy offline tokens with bounded concurrency.
 * Never aborts the entire batch when an individual shop fails.
 */
export async function batchMigrateLegacyTokens(
  entries: BatchMigrationEntry[],
  options: {
    store: MigrateToExpiringTokenOptions['store'];
    fetchImpl?: FetchLike;
    now?: () => number;
    concurrency?: number;
    timeoutMs?: number;
  },
): Promise<BatchMigrationSummary> {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 20));
  const results: BatchMigrationResultItem[] = new Array(entries.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= entries.length) return;
      const entry = entries[idx];
      if (!entry) return;

      let normalizedShop = entry.shop;
      try {
        normalizedShop = normalizeShopDomain(entry.shop);
        const existing = options.store ? await options.store.get(normalizedShop) : null;
        if (existing && existing.tokenType === 'expiring' && existing.status === 'active') {
          results[idx] = {
            shop: normalizedShop,
            outcome: 'skipped_already_expiring',
            accessTokenExpiresAt: existing.accessTokenExpiresAt,
            refreshTokenExpiresAt: existing.refreshTokenExpiresAt,
          };
          continue;
        }

        const migrated = await migrateToExpiringToken({
          shop: normalizedShop,
          clientId: entry.clientId,
          clientSecret: entry.clientSecret,
          subjectToken: entry.subjectToken,
          scopeFallback: entry.scopeFallback,
          store: options.store,
          fetchImpl: options.fetchImpl,
          now: options.now,
          timeoutMs: options.timeoutMs,
          existingRecord: existing,
        });

        results[idx] = {
          shop: normalizedShop,
          outcome: 'migrated',
          accessTokenExpiresAt: migrated.accessTokenExpiresAt,
          refreshTokenExpiresAt: migrated.refreshTokenExpiresAt,
        };
      } catch (err) {
        if (err instanceof ShopifyOAuthError) {
          if (err.requiresReauth) {
            if (options.store) {
              await options.store.markReauthRequired(
                normalizedShop,
                err.code,
                (options.now ?? Date.now)(),
              );
            }
            results[idx] = {
              shop: normalizedShop,
              outcome: 'failed_reauth',
              errorCode: err.code,
              message: err.message,
            };
          } else if (err.retryable) {
            results[idx] = {
              shop: normalizedShop,
              outcome: 'failed_transient',
              errorCode: err.code,
              message: err.message,
            };
          } else {
            results[idx] = {
              shop: normalizedShop,
              outcome: 'failed_fatal',
              errorCode: err.code,
              message: err.message,
            };
          }
        } else {
          results[idx] = {
            shop: normalizedShop,
            outcome: 'failed_fatal',
            errorCode: 'unexpected_error',
            message: err instanceof Error ? err.message : 'Unexpected failure',
          };
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, entries.length) }, () => worker()),
  );

  let migrated = 0;
  let skipped = 0;
  let failedReauth = 0;
  let failedTransient = 0;
  let failedFatal = 0;

  for (const r of results) {
    if (r.outcome === 'migrated') migrated++;
    else if (r.outcome === 'skipped_already_expiring') skipped++;
    else if (r.outcome === 'failed_reauth') failedReauth++;
    else if (r.outcome === 'failed_transient') failedTransient++;
    else failedFatal++;
  }

  return {
    total: entries.length,
    migrated,
    skipped,
    failedReauth,
    failedTransient,
    failedFatal,
    results,
  };
}
