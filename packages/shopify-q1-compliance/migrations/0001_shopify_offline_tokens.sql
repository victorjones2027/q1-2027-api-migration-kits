-- Compatible with SQLite (node:sqlite / better-sqlite3) and Cloudflare D1.
-- Store access_token and refresh_token encrypted at rest (see createAesGcmCipher).

CREATE TABLE IF NOT EXISTS shopify_offline_tokens (
  shop TEXT PRIMARY KEY NOT NULL,
  token_type TEXT NOT NULL CHECK (token_type IN ('legacy_non_expiring', 'expiring')),
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  scope TEXT NOT NULL DEFAULT '',
  access_token_expires_at INTEGER,
  refresh_token_expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reauth_required')),
  version INTEGER NOT NULL DEFAULT 1,
  last_rotated_at INTEGER,
  last_error_code TEXT,
  last_error_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shopify_tokens_status
  ON shopify_offline_tokens (status);

CREATE INDEX IF NOT EXISTS idx_shopify_tokens_expiry
  ON shopify_offline_tokens (access_token_expires_at)
  WHERE token_type = 'expiring' AND status = 'active';

CREATE INDEX IF NOT EXISTS idx_shopify_tokens_refresh_expiry
  ON shopify_offline_tokens (refresh_token_expires_at)
  WHERE token_type = 'expiring' AND status = 'active';

-- Audit trail deliberately excludes any token plaintext or secret values.
CREATE TABLE IF NOT EXISTS shopify_token_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'legacy_migrated',
      'token_refreshed',
      'refresh_conflict_resolved',
      'reauth_required',
      'transient_error'
    )
  ),
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shopify_token_events_shop
  ON shopify_token_events (shop, created_at DESC);
