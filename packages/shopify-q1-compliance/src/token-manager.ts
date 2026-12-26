import {
  buildOAuthErrorFromResponse,
  fetchWithTimeout,
  migrateToExpiringToken,
  normalizeShopDomain,
  validateExpiringTokenPayload,
} from './token-migration.ts';
import {
  ShopifyOAuthError,
  type AccessTokenResult,
  type ExpiringTokenManagerOptions,
  type FetchLike,
  type LegacyTokenPolicy,
  type ShopTokenRecord,
  type ShopifyTokenResponse,
} from './types.ts';

const DEFAULT_REFRESH_SKEW_MS = 5 * 60 * 1000; // Refresh 5 minutes before expiry
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_BACKOFF_MS = 250;
const DEFAULT_MAX_BACKOFF_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 10_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Concurrency-safe expiring offline access token manager for Shopify public apps.
 *
 * Prevents single-use `refresh_token` rotation races via:
 * 1. Per-shop in-flight promise deduplication (in-process lock).
 * 2. Optimistic compare-and-swap on `version` + `refresh_token` across workers.
 * 3. Safe failure degradation on `invalid_grant` (marks `reauth_required` without retry storms).
 */
export class ExpiringTokenManager {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly store: ExpiringTokenManagerOptions['store'];
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly refreshSkewMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly timeoutMs: number;
  private readonly legacyPolicy: LegacyTokenPolicy;
  private readonly allowStaleOnTransientError: boolean;
  private readonly onReauthRequired: ExpiringTokenManagerOptions['onReauthRequired'];
  private readonly onLegacyTokenDetected: ExpiringTokenManagerOptions['onLegacyTokenDetected'];
  private readonly onDegraded: ExpiringTokenManagerOptions['onDegraded'];

  private readonly inFlight = new Map<string, Promise<AccessTokenResult>>();

  constructor(options: ExpiringTokenManagerOptions) {
    this.clientId = options.clientId.trim();
    this.clientSecret = options.clientSecret.trim();
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.legacyPolicy = options.legacyPolicy ?? 'migrate';
    this.allowStaleOnTransientError = options.allowStaleOnTransientError ?? true;
    this.onReauthRequired = options.onReauthRequired;
    this.onLegacyTokenDetected = options.onLegacyTokenDetected;
    this.onDegraded = options.onDegraded;

    if (!this.clientId || !this.clientSecret) {
      throw new Error('ExpiringTokenManager requires non-empty clientId and clientSecret.');
    }
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  async getValidAccessToken(
    rawShop: string,
    options?: { forceRefresh?: boolean },
  ): Promise<AccessTokenResult> {
    const shop = normalizeShopDomain(rawShop);
    const forceRefresh = options?.forceRefresh ?? false;

    const record = await this.store.get(shop);
    if (!record) {
      throw new ShopifyOAuthError(`No stored Shopify offline token found for ${shop}.`, {
        code: 'token_not_found',
        shop,
        retryable: false,
        requiresReauth: true,
      });
    }

    if (record.status === 'reauth_required') {
      throw new ShopifyOAuthError(
        `Shopify offline token for ${shop} requires merchant re-authentication (${record.lastErrorCode ?? 'invalid_grant'}).`,
        {
          code: record.lastErrorCode ?? 'reauth_required',
          shop,
          retryable: false,
          requiresReauth: true,
        },
      );
    }

    // Handle legacy non-expiring offline tokens explicitly.
    if (record.tokenType === 'legacy_non_expiring') {
      if (this.onLegacyTokenDetected) {
        await this.onLegacyTokenDetected(shop);
      }
      if (this.legacyPolicy === 'reject') {
        throw new ShopifyOAuthError(
          `Legacy non-expiring offline token blocked for ${shop} (deadline: 2027-01-01).`,
          {
            code: 'legacy_token_blocked',
            shop,
            retryable: false,
            requiresReauth: false,
          },
        );
      }
      if (this.legacyPolicy === 'warn') {
        return {
          shop,
          accessToken: record.accessToken,
          tokenType: 'legacy_non_expiring',
          expiresAt: null,
          refreshed: false,
          migrated: false,
          degraded: true,
          warning: 'Legacy non-expiring offline token detected; migrate with expiring=1 before 2027-01-01.',
        };
      }
      return this.runLocked(shop, () => this.migrateLegacyLocked(shop, record));
    }

    const nowMs = this.now();
    const isFresh =
      !forceRefresh &&
      record.accessTokenExpiresAt !== null &&
      record.accessTokenExpiresAt - this.refreshSkewMs > nowMs;

    if (isFresh) {
      return {
        shop,
        accessToken: record.accessToken,
        tokenType: 'expiring',
        expiresAt: record.accessTokenExpiresAt,
        refreshed: false,
        migrated: false,
        degraded: false,
      };
    }

    // Check if refresh token itself has already expired before issuing a doomed request.
    if (record.refreshTokenExpiresAt !== null && record.refreshTokenExpiresAt <= nowMs) {
      await this.degradeToReauth(shop, record, 'refresh_token_expired', 'Refresh token TTL elapsed.');
      throw new ShopifyOAuthError(
        `Refresh token expired for ${shop}; merchant must re-authorize the app.`,
        {
          code: 'refresh_token_expired',
          shop,
          retryable: false,
          requiresReauth: true,
        },
      );
    }

    return this.runLocked(shop, () => this.refreshLocked(shop, forceRefresh));
  }

  private async runLocked(
    shop: string,
    work: () => Promise<AccessTokenResult>,
  ): Promise<AccessTokenResult> {
    const existing = this.inFlight.get(shop);
    if (existing) {
      return existing;
    }

    const promise = work().finally(() => {
      if (this.inFlight.get(shop) === promise) {
        this.inFlight.delete(shop);
      }
    });
    this.inFlight.set(shop, promise);
    return promise;
  }

  private async migrateLegacyLocked(
    shop: string,
    snapshot: ShopTokenRecord,
  ): Promise<AccessTokenResult> {
    const latest = await this.store.get(shop);
    if (latest && latest.tokenType === 'expiring' && latest.status === 'active') {
      return {
        shop,
        accessToken: latest.accessToken,
        tokenType: 'expiring',
        expiresAt: latest.accessTokenExpiresAt,
        refreshed: false,
        migrated: false,
        degraded: false,
      };
    }

    const source = latest ?? snapshot;
    try {
      const migrated = await migrateToExpiringToken({
        shop,
        clientId: this.clientId,
        clientSecret: this.clientSecret,
        subjectToken: source.accessToken,
        scopeFallback: source.scope,
        store: this.store,
        fetchImpl: this.fetchImpl,
        now: this.now,
        timeoutMs: this.timeoutMs,
        existingRecord: source,
      });
      return {
        shop,
        accessToken: migrated.accessToken,
        tokenType: 'expiring',
        expiresAt: migrated.accessTokenExpiresAt,
        refreshed: false,
        migrated: true,
        degraded: false,
      };
    } catch (err) {
      if (err instanceof ShopifyOAuthError && err.requiresReauth) {
        await this.degradeToReauth(shop, source, err.code, err.message);
      }
      throw err;
    }
  }

  private async refreshLocked(
    shop: string,
    forceRefresh: boolean,
  ): Promise<AccessTokenResult> {
    const current = await this.store.get(shop);
    if (!current) {
      throw new ShopifyOAuthError(`Token vanished for ${shop} during refresh.`, {
        code: 'token_not_found',
        shop,
        requiresReauth: true,
      });
    }
    if (current.status === 'reauth_required') {
      throw new ShopifyOAuthError(
        `Shopify offline token for ${shop} requires re-authentication (${current.lastErrorCode ?? 'invalid_grant'}).`,
        {
          code: current.lastErrorCode ?? 'reauth_required',
          shop,
          requiresReauth: true,
        },
      );
    }

    const nowMs = this.now();
    if (
      !forceRefresh &&
      current.tokenType === 'expiring' &&
      current.accessTokenExpiresAt !== null &&
      current.accessTokenExpiresAt - this.refreshSkewMs > nowMs
    ) {
      return {
        shop,
        accessToken: current.accessToken,
        tokenType: 'expiring',
        expiresAt: current.accessTokenExpiresAt,
        refreshed: false,
        migrated: false,
        degraded: false,
      };
    }

    if (!current.refreshToken) {
      await this.degradeToReauth(shop, current, 'missing_refresh_token', 'No refresh token stored.');
      throw new ShopifyOAuthError(`Stored expiring token for ${shop} has no refresh_token.`, {
        code: 'missing_refresh_token',
        shop,
        requiresReauth: true,
      });
    }

    let lastError: ShopifyOAuthError | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const rotated = await this.performRefreshRequest(shop, current);
        const swapped = await this.store.compareAndSwap(
          shop,
          current.refreshToken,
          current.version,
          rotated,
        );

        if (swapped) {
          if (this.store.recordEvent) {
            await this.store.recordEvent({
              shop,
              eventType: 'token_refreshed',
              detail: `version=${rotated.version}`,
              createdAt: rotated.updatedAt,
            });
          }
          return {
            shop,
            accessToken: rotated.accessToken,
            tokenType: 'expiring',
            expiresAt: rotated.accessTokenExpiresAt,
            refreshed: true,
            migrated: false,
            degraded: false,
          };
        }

        // Another worker rotated the token while our request was in flight.
        const reloaded = await this.store.get(shop);
        if (reloaded && reloaded.status === 'active' && reloaded.version > current.version) {
          if (this.store.recordEvent) {
            await this.store.recordEvent({
              shop,
              eventType: 'refresh_conflict_resolved',
              detail: `adopted_version=${reloaded.version}`,
              createdAt: this.now(),
            });
          }
          return {
            shop,
            accessToken: reloaded.accessToken,
            tokenType: reloaded.tokenType,
            expiresAt: reloaded.accessTokenExpiresAt,
            refreshed: true,
            migrated: false,
            degraded: false,
          };
        }

        // Fallback: persist our newly issued token so we don't strand the rotated pair.
        await this.store.upsert(rotated);
        return {
          shop,
          accessToken: rotated.accessToken,
          tokenType: 'expiring',
          expiresAt: rotated.accessTokenExpiresAt,
          refreshed: true,
          migrated: false,
          degraded: false,
        };
      } catch (err) {
        const oauthErr =
          err instanceof ShopifyOAuthError
            ? err
            : new ShopifyOAuthError(
                err instanceof Error ? err.message : 'Unexpected refresh failure',
                { code: 'unexpected_error', shop, retryable: false, cause: err },
              );
        lastError = oauthErr;

        if (oauthErr.requiresReauth) {
          // Check if another worker already rotated to a newer active token before declaring reauth!
          const check = await this.store.get(shop);
          if (check && check.status === 'active' && check.version > current.version) {
            if (this.store.recordEvent) {
              await this.store.recordEvent({
                shop,
                eventType: 'refresh_conflict_resolved',
                detail: `recovered_from_${oauthErr.code}_v${check.version}`,
                createdAt: this.now(),
              });
            }
            return {
              shop,
              accessToken: check.accessToken,
              tokenType: check.tokenType,
              expiresAt: check.accessTokenExpiresAt,
              refreshed: true,
              migrated: false,
              degraded: false,
            };
          }
          await this.degradeToReauth(shop, current, oauthErr.code, oauthErr.message);
          throw oauthErr;
        }

        if (!oauthErr.retryable || attempt >= this.maxRetries) {
          break;
        }

        const backoff = this.computeBackoffMs(attempt, oauthErr.retryAfterMs);
        await this.sleep(backoff);
      }
    }

    const finalError = lastError ?? new ShopifyOAuthError(`Token refresh failed for ${shop}.`, {
      code: 'refresh_failed',
      shop,
      retryable: true,
    });

    if (this.store.recordEvent) {
      await this.store.recordEvent({
        shop,
        eventType: 'transient_error',
        detail: `${finalError.code}`,
        createdAt: this.now(),
      });
    }

    // Graceful degradation: return current access token ONLY if not hard-expired.
    if (
      this.allowStaleOnTransientError &&
      current.accessTokenExpiresAt !== null &&
      current.accessTokenExpiresAt > this.now()
    ) {
      if (this.onDegraded) {
        await this.onDegraded(shop, finalError);
      }
      return {
        shop,
        accessToken: current.accessToken,
        tokenType: 'expiring',
        expiresAt: current.accessTokenExpiresAt,
        refreshed: false,
        migrated: false,
        degraded: true,
        warning: `Refresh temporarily failed (${finalError.code}); serving unexpired cached access token.`,
      };
    }

    throw finalError;
  }

  private async performRefreshRequest(
    shop: string,
    current: ShopTokenRecord,
  ): Promise<ShopTokenRecord> {
    const refreshToken = current.refreshToken ?? '';
    const secrets = [this.clientSecret, refreshToken];
    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    const response = await fetchWithTimeout(
      this.fetchImpl,
      `https://${shop}/admin/oauth/access_token`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      },
      this.timeoutMs,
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
        this.now(),
        secrets,
        'refresh',
      );
    }

    let payload: ShopifyTokenResponse;
    try {
      payload = JSON.parse(rawText) as ShopifyTokenResponse;
    } catch (err) {
      throw new ShopifyOAuthError(`Shopify OAuth refresh returned invalid JSON for ${shop}.`, {
        code: 'invalid_json',
        shop,
        status: response.status,
        retryable: false,
        cause: err,
      });
    }

    return validateExpiringTokenPayload(payload, shop, this.now(), current.scope, current);
  }

  private computeBackoffMs(attempt: number, retryAfterMs?: number): number {
    if (retryAfterMs !== undefined && retryAfterMs >= 0) {
      return Math.min(retryAfterMs, this.maxBackoffMs);
    }
    const exp = Math.min(this.baseBackoffMs * 2 ** attempt, this.maxBackoffMs);
    const jitter = Math.round(exp * 0.25 * this.random());
    return Math.min(exp + jitter, this.maxBackoffMs);
  }

  private async degradeToReauth(
    shop: string,
    record: ShopTokenRecord,
    code: string,
    reason: string,
  ): Promise<void> {
    const at = this.now();
    await this.store.markReauthRequired(shop, code, at);
    if (this.store.recordEvent) {
      await this.store.recordEvent({
        shop,
        eventType: 'reauth_required',
        detail: code,
        createdAt: at,
      });
    }
    if (this.onReauthRequired) {
      await this.onReauthRequired({
        shop,
        code,
        reason,
        lastRotatedAt: record.lastRotatedAt,
        occurredAt: at,
      });
    }
  }
}
