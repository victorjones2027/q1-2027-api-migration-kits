export type TokenType = 'legacy_non_expiring' | 'expiring';

export type TokenStatus = 'active' | 'reauth_required';

export type TokenEventType =
  | 'legacy_migrated'
  | 'token_refreshed'
  | 'refresh_conflict_resolved'
  | 'reauth_required'
  | 'transient_error';

export type LegacyTokenPolicy = 'migrate' | 'warn' | 'reject';

export interface ShopTokenRecord {
  shop: string;
  tokenType: TokenType;
  accessToken: string;
  refreshToken: string | null;
  scope: string;
  accessTokenExpiresAt: number | null;
  refreshTokenExpiresAt: number | null;
  status: TokenStatus;
  version: number;
  lastRotatedAt: number | null;
  lastErrorCode: string | null;
  lastErrorAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface TokenEvent {
  shop: string;
  eventType: TokenEventType;
  detail?: string;
  createdAt: number;
}

export interface TokenCipher {
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

export interface TokenStore {
  migrate(): Promise<void> | void;
  get(shop: string): Promise<ShopTokenRecord | null> | ShopTokenRecord | null;
  upsert(record: ShopTokenRecord): Promise<void> | void;
  compareAndSwap(
    shop: string,
    expectedRefreshToken: string | null,
    expectedVersion: number,
    nextRecord: ShopTokenRecord,
  ): Promise<boolean> | boolean;
  markReauthRequired(
    shop: string,
    errorCode: string,
    at: number,
  ): Promise<void> | void;
  listLegacy(): Promise<ShopTokenRecord[]> | ShopTokenRecord[];
  listDueForRefresh(cutoffMs: number): Promise<ShopTokenRecord[]> | ShopTokenRecord[];
  listByStatus(status: TokenStatus): Promise<ShopTokenRecord[]> | ShopTokenRecord[];
  recordEvent?(event: TokenEvent): Promise<void> | void;
}

export interface ShopifyOAuthErrorOptions {
  code: string;
  shop: string;
  status?: number;
  retryable?: boolean;
  requiresReauth?: boolean;
  retryAfterMs?: number;
  cause?: unknown;
}

export class ShopifyOAuthError extends Error {
  readonly code: string;
  readonly shop: string;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly requiresReauth: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, options: ShopifyOAuthErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ShopifyOAuthError';
    this.code = options.code;
    this.shop = options.shop;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.requiresReauth = options.requiresReauth ?? false;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface ShopifyTokenResponse {
  access_token: string;
  scope?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface MigrateToExpiringTokenOptions {
  shop: string;
  clientId: string;
  clientSecret: string;
  subjectToken: string;
  scopeFallback?: string;
  store?: TokenStore;
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  existingRecord?: ShopTokenRecord | null;
}

export interface BatchMigrationEntry {
  shop: string;
  clientId: string;
  clientSecret: string;
  subjectToken: string;
  scopeFallback?: string;
}

export interface BatchMigrationResultItem {
  shop: string;
  outcome: 'migrated' | 'skipped_already_expiring' | 'failed_reauth' | 'failed_transient' | 'failed_fatal';
  errorCode?: string;
  message?: string;
  accessTokenExpiresAt?: number | null;
  refreshTokenExpiresAt?: number | null;
}

export interface BatchMigrationSummary {
  total: number;
  migrated: number;
  skipped: number;
  failedReauth: number;
  failedTransient: number;
  failedFatal: number;
  results: BatchMigrationResultItem[];
}

export interface AccessTokenResult {
  shop: string;
  accessToken: string;
  tokenType: TokenType;
  expiresAt: number | null;
  refreshed: boolean;
  migrated: boolean;
  degraded: boolean;
  warning?: string;
}

export interface ReauthNotification {
  shop: string;
  code: string;
  reason: string;
  lastRotatedAt: number | null;
  occurredAt: number;
}

export interface ExpiringTokenManagerOptions {
  clientId: string;
  clientSecret: string;
  store: TokenStore;
  fetchImpl?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  refreshSkewMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  timeoutMs?: number;
  legacyPolicy?: LegacyTokenPolicy;
  allowStaleOnTransientError?: boolean;
  onReauthRequired?: (info: ReauthNotification) => Promise<void> | void;
  onLegacyTokenDetected?: (shop: string) => Promise<void> | void;
  onDegraded?: (shop: string, error: ShopifyOAuthError) => Promise<void> | void;
}

export type ScriptCategory =
  | 'analytics_pixel'
  | 'marketing_pixel'
  | 'ui_widget'
  | 'chat_support'
  | 'reviews_social'
  | 'consent_privacy'
  | 'unknown';

export type MigrationTarget =
  | 'web_pixel'
  | 'theme_app_embed'
  | 'manual_audit';

export interface DetectedScriptTag {
  url: string;
  host: string;
  source: 'asyncLoad' | 'script_tag_loader' | 'cdn_script_tag';
  category: ScriptCategory;
  recommendedTarget: MigrationTarget;
  rationale: string;
}

export interface ScriptTagScanReport {
  target: string;
  scannedAt: string;
  hasAsyncLoad: boolean;
  asyncLoadUrlCount: number;
  hasWebPixelsManager: boolean;
  riskLevel: 'none' | 'low' | 'medium' | 'high';
  shutdownDate: '2027-03-01';
  freezeDate: '2026-10-01';
  detectedScripts: DetectedScriptTag[];
  summary: string;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ success?: boolean; meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  exec?(query: string): Promise<unknown>;
}
