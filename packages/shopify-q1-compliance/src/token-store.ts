import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type {
  D1DatabaseLike,
  ShopTokenRecord,
  TokenCipher,
  TokenEvent,
  TokenStatus,
  TokenStore,
  TokenType,
} from './types.ts';

export const SHOPIFY_OFFLINE_TOKENS_SCHEMA_SQL = readFileSync(
  new URL('../migrations/0001_shopify_offline_tokens.sql', import.meta.url),
  'utf8',
);

const PASSTHROUGH_CIPHER: TokenCipher = {
  encrypt: (plaintext) => plaintext,
  decrypt: (ciphertext) => ciphertext,
};

/**
 * Creates a zero-dependency AES-256-GCM cipher for encrypting access_token
 * and refresh_token values at rest in SQLite or Cloudflare D1.
 */
export function createAesGcmCipher(key: Uint8Array | string): TokenCipher {
  const keyBuf = typeof key === 'string' ? Buffer.from(key, 'hex') : Buffer.from(key);
  if (keyBuf.length !== 32) {
    throw new Error('AES-256-GCM cipher requires a 32-byte key (64 hex characters).');
  }
  return {
    encrypt(plaintext: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
    },
    decrypt(ciphertext: string): string {
      if (!ciphertext.startsWith('v1:')) {
        throw new Error('Unexpected ciphertext format (expected v1:iv:tag:data).');
      }
      const parts = ciphertext.split(':');
      if (parts.length !== 4 || !parts[1] || !parts[2] || !parts[3]) {
        throw new Error('Malformed encrypted token payload.');
      }
      const iv = Buffer.from(parts[1], 'base64');
      const tag = Buffer.from(parts[2], 'base64');
      const data = Buffer.from(parts[3], 'base64');
      const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    },
  };
}

interface TokenDbRow {
  shop: string;
  token_type: string;
  access_token: string;
  refresh_token: string | null;
  scope: string;
  access_token_expires_at: number | null;
  refresh_token_expires_at: number | null;
  status: string;
  version: number;
  last_rotated_at: number | null;
  last_error_code: string | null;
  last_error_at: number | null;
  created_at: number;
  updated_at: number;
}

function rowToRecord(row: TokenDbRow, cipher: TokenCipher): ShopTokenRecord {
  return {
    shop: row.shop,
    tokenType: row.token_type as TokenType,
    accessToken: cipher.decrypt(row.access_token),
    refreshToken: row.refresh_token !== null ? cipher.decrypt(row.refresh_token) : null,
    scope: row.scope,
    accessTokenExpiresAt: row.access_token_expires_at,
    refreshTokenExpiresAt: row.refresh_token_expires_at,
    status: row.status as TokenStatus,
    version: row.version,
    lastRotatedAt: row.last_rotated_at,
    lastErrorCode: row.last_error_code,
    lastErrorAt: row.last_error_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function cloneRecord(record: ShopTokenRecord): ShopTokenRecord {
  return { ...record };
}

export class MemoryTokenStore implements TokenStore {
  private readonly rows = new Map<string, ShopTokenRecord>();
  readonly events: TokenEvent[] = [];

  migrate(): void {
    // No-op for in-memory store.
  }

  get(shop: string): ShopTokenRecord | null {
    const row = this.rows.get(shop);
    return row ? cloneRecord(row) : null;
  }

  upsert(record: ShopTokenRecord): void {
    this.rows.set(record.shop, cloneRecord(record));
  }

  compareAndSwap(
    shop: string,
    expectedRefreshToken: string | null,
    expectedVersion: number,
    nextRecord: ShopTokenRecord,
  ): boolean {
    const current = this.rows.get(shop);
    if (!current) return false;
    if (current.version !== expectedVersion) return false;
    if (current.refreshToken !== expectedRefreshToken) return false;
    this.rows.set(shop, cloneRecord(nextRecord));
    return true;
  }

  markReauthRequired(shop: string, errorCode: string, at: number): void {
    const current = this.rows.get(shop);
    if (!current) return;
    this.rows.set(shop, {
      ...current,
      status: 'reauth_required',
      version: current.version + 1,
      lastErrorCode: errorCode,
      lastErrorAt: at,
      updatedAt: at,
    });
  }

  listLegacy(): ShopTokenRecord[] {
    return [...this.rows.values()]
      .filter((r) => r.tokenType === 'legacy_non_expiring')
      .map(cloneRecord);
  }

  listDueForRefresh(cutoffMs: number): ShopTokenRecord[] {
    return [...this.rows.values()]
      .filter(
        (r) =>
          r.tokenType === 'expiring' &&
          r.status === 'active' &&
          r.accessTokenExpiresAt !== null &&
          r.accessTokenExpiresAt <= cutoffMs,
      )
      .map(cloneRecord);
  }

  listByStatus(status: TokenStatus): ShopTokenRecord[] {
    return [...this.rows.values()]
      .filter((r) => r.status === status)
      .map(cloneRecord);
  }

  recordEvent(event: TokenEvent): void {
    this.events.push({ ...event });
  }
}

export interface SqliteTokenStoreOptions {
  path: string;
  cipher?: TokenCipher;
}

export class SqliteTokenStore implements TokenStore {
  readonly db: DatabaseSync;
  private readonly cipher: TokenCipher;

  constructor(options: SqliteTokenStoreOptions | string) {
    const opts = typeof options === 'string' ? { path: options } : options;
    this.db = new DatabaseSync(opts.path);
    this.cipher = opts.cipher ?? PASSTHROUGH_CIPHER;
  }

  migrate(): void {
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SHOPIFY_OFFLINE_TOKENS_SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  get(shop: string): ShopTokenRecord | null {
    const stmt = this.db.prepare(
      'SELECT * FROM shopify_offline_tokens WHERE shop = ?',
    );
    const row = stmt.get(shop) as unknown as TokenDbRow | undefined;
    return row ? rowToRecord(row, this.cipher) : null;
  }

  upsert(record: ShopTokenRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO shopify_offline_tokens (
        shop, token_type, access_token, refresh_token, scope,
        access_token_expires_at, refresh_token_expires_at,
        status, version, last_rotated_at, last_error_code, last_error_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shop) DO UPDATE SET
        token_type = excluded.token_type,
        access_token = excluded.access_token,
        refresh_token = excluded.refresh_token,
        scope = excluded.scope,
        access_token_expires_at = excluded.access_token_expires_at,
        refresh_token_expires_at = excluded.refresh_token_expires_at,
        status = excluded.status,
        version = excluded.version,
        last_rotated_at = excluded.last_rotated_at,
        last_error_code = excluded.last_error_code,
        last_error_at = excluded.last_error_at,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      record.shop,
      record.tokenType,
      this.cipher.encrypt(record.accessToken),
      record.refreshToken !== null ? this.cipher.encrypt(record.refreshToken) : null,
      record.scope,
      record.accessTokenExpiresAt,
      record.refreshTokenExpiresAt,
      record.status,
      record.version,
      record.lastRotatedAt,
      record.lastErrorCode,
      record.lastErrorAt,
      record.createdAt,
      record.updatedAt,
    );
  }

  compareAndSwap(
    shop: string,
    expectedRefreshToken: string | null,
    expectedVersion: number,
    nextRecord: ShopTokenRecord,
  ): boolean {
    // Compare by monotonic version first; if encryption uses random IV, never compare ciphertext!
    const current = this.get(shop);
    if (!current || current.version !== expectedVersion || current.refreshToken !== expectedRefreshToken) {
      return false;
    }
    const stmt = this.db.prepare(`
      UPDATE shopify_offline_tokens
      SET
        token_type = ?,
        access_token = ?,
        refresh_token = ?,
        scope = ?,
        access_token_expires_at = ?,
        refresh_token_expires_at = ?,
        status = ?,
        version = ?,
        last_rotated_at = ?,
        last_error_code = ?,
        last_error_at = ?,
        updated_at = ?
      WHERE shop = ? AND version = ?
    `);
    const result = stmt.run(
      nextRecord.tokenType,
      this.cipher.encrypt(nextRecord.accessToken),
      nextRecord.refreshToken !== null ? this.cipher.encrypt(nextRecord.refreshToken) : null,
      nextRecord.scope,
      nextRecord.accessTokenExpiresAt,
      nextRecord.refreshTokenExpiresAt,
      nextRecord.status,
      nextRecord.version,
      nextRecord.lastRotatedAt,
      nextRecord.lastErrorCode,
      nextRecord.lastErrorAt,
      nextRecord.updatedAt,
      shop,
      expectedVersion,
    );
    return Number(result.changes) === 1;
  }

  markReauthRequired(shop: string, errorCode: string, at: number): void {
    const stmt = this.db.prepare(`
      UPDATE shopify_offline_tokens
      SET status = 'reauth_required',
          version = version + 1,
          last_error_code = ?,
          last_error_at = ?,
          updated_at = ?
      WHERE shop = ?
    `);
    stmt.run(errorCode, at, at, shop);
  }

  listLegacy(): ShopTokenRecord[] {
    const stmt = this.db.prepare(
      "SELECT * FROM shopify_offline_tokens WHERE token_type = 'legacy_non_expiring' ORDER BY shop ASC",
    );
    const rows = stmt.all() as unknown as TokenDbRow[];
    return rows.map((r) => rowToRecord(r, this.cipher));
  }

  listDueForRefresh(cutoffMs: number): ShopTokenRecord[] {
    const stmt = this.db.prepare(`
      SELECT * FROM shopify_offline_tokens
      WHERE token_type = 'expiring'
        AND status = 'active'
        AND access_token_expires_at IS NOT NULL
        AND access_token_expires_at <= ?
      ORDER BY access_token_expires_at ASC
    `);
    const rows = stmt.all(cutoffMs) as unknown as TokenDbRow[];
    return rows.map((r) => rowToRecord(r, this.cipher));
  }

  listByStatus(status: TokenStatus): ShopTokenRecord[] {
    const stmt = this.db.prepare(
      'SELECT * FROM shopify_offline_tokens WHERE status = ? ORDER BY shop ASC',
    );
    const rows = stmt.all(status) as unknown as TokenDbRow[];
    return rows.map((r) => rowToRecord(r, this.cipher));
  }

  recordEvent(event: TokenEvent): void {
    const stmt = this.db.prepare(
      'INSERT INTO shopify_token_events (shop, event_type, detail, created_at) VALUES (?, ?, ?, ?)',
    );
    stmt.run(event.shop, event.eventType, event.detail ?? null, event.createdAt);
  }

  listEvents(shop: string, limit = 50): TokenEvent[] {
    const stmt = this.db.prepare(
      'SELECT shop, event_type, detail, created_at FROM shopify_token_events WHERE shop = ? ORDER BY id DESC LIMIT ?',
    );
    const rows = stmt.all(shop, limit) as unknown as Array<{
      shop: string;
      event_type: string;
      detail: string | null;
      created_at: number;
    }>;
    return rows.map((r) => ({
      shop: r.shop,
      eventType: r.event_type as TokenEvent['eventType'],
      detail: r.detail ?? undefined,
      createdAt: r.created_at,
    }));
  }
}

export interface D1TokenStoreOptions {
  db: D1DatabaseLike;
  cipher?: TokenCipher;
}

/**
 * Cloudflare D1 adapter implementing the identical TokenStore contract
 * without importing any Cloudflare SDK dependency.
 */
export class D1TokenStore implements TokenStore {
  private readonly db: D1DatabaseLike;
  private readonly cipher: TokenCipher;

  constructor(options: D1TokenStoreOptions) {
    this.db = options.db;
    this.cipher = options.cipher ?? PASSTHROUGH_CIPHER;
  }

  async migrate(): Promise<void> {
    if (this.db.exec) {
      await this.db.exec(SHOPIFY_OFFLINE_TOKENS_SCHEMA_SQL);
      return;
    }
    const statements = SHOPIFY_OFFLINE_TOKENS_SCHEMA_SQL
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith('--'));
    for (const sql of statements) {
      await this.db.prepare(sql).run();
    }
  }

  async get(shop: string): Promise<ShopTokenRecord | null> {
    const row = await this.db
      .prepare('SELECT * FROM shopify_offline_tokens WHERE shop = ?')
      .bind(shop)
      .first<TokenDbRow>();
    return row ? rowToRecord(row, this.cipher) : null;
  }

  async upsert(record: ShopTokenRecord): Promise<void> {
    await this.db
      .prepare(`
        INSERT INTO shopify_offline_tokens (
          shop, token_type, access_token, refresh_token, scope,
          access_token_expires_at, refresh_token_expires_at,
          status, version, last_rotated_at, last_error_code, last_error_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop) DO UPDATE SET
          token_type = excluded.token_type,
          access_token = excluded.access_token,
          refresh_token = excluded.refresh_token,
          scope = excluded.scope,
          access_token_expires_at = excluded.access_token_expires_at,
          refresh_token_expires_at = excluded.refresh_token_expires_at,
          status = excluded.status,
          version = excluded.version,
          last_rotated_at = excluded.last_rotated_at,
          last_error_code = excluded.last_error_code,
          last_error_at = excluded.last_error_at,
          updated_at = excluded.updated_at
      `)
      .bind(
        record.shop,
        record.tokenType,
        this.cipher.encrypt(record.accessToken),
        record.refreshToken !== null ? this.cipher.encrypt(record.refreshToken) : null,
        record.scope,
        record.accessTokenExpiresAt,
        record.refreshTokenExpiresAt,
        record.status,
        record.version,
        record.lastRotatedAt,
        record.lastErrorCode,
        record.lastErrorAt,
        record.createdAt,
        record.updatedAt,
      )
      .run();
  }

  async compareAndSwap(
    shop: string,
    expectedRefreshToken: string | null,
    expectedVersion: number,
    nextRecord: ShopTokenRecord,
  ): Promise<boolean> {
    const current = await this.get(shop);
    if (!current || current.version !== expectedVersion || current.refreshToken !== expectedRefreshToken) {
      return false;
    }
    const result = await this.db
      .prepare(`
        UPDATE shopify_offline_tokens
        SET
          token_type = ?,
          access_token = ?,
          refresh_token = ?,
          scope = ?,
          access_token_expires_at = ?,
          refresh_token_expires_at = ?,
          status = ?,
          version = ?,
          last_rotated_at = ?,
          last_error_code = ?,
          last_error_at = ?,
          updated_at = ?
        WHERE shop = ? AND version = ?
      `)
      .bind(
        nextRecord.tokenType,
        this.cipher.encrypt(nextRecord.accessToken),
        nextRecord.refreshToken !== null ? this.cipher.encrypt(nextRecord.refreshToken) : null,
        nextRecord.scope,
        nextRecord.accessTokenExpiresAt,
        nextRecord.refreshTokenExpiresAt,
        nextRecord.status,
        nextRecord.version,
        nextRecord.lastRotatedAt,
        nextRecord.lastErrorCode,
        nextRecord.lastErrorAt,
        nextRecord.updatedAt,
        shop,
        expectedVersion,
      )
      .run();
    return (result.meta?.changes ?? 0) === 1;
  }

  async markReauthRequired(shop: string, errorCode: string, at: number): Promise<void> {
    await this.db
      .prepare(`
        UPDATE shopify_offline_tokens
        SET status = 'reauth_required',
            version = version + 1,
            last_error_code = ?,
            last_error_at = ?,
            updated_at = ?
        WHERE shop = ?
      `)
      .bind(errorCode, at, at, shop)
      .run();
  }

  async listLegacy(): Promise<ShopTokenRecord[]> {
    const res = await this.db
      .prepare("SELECT * FROM shopify_offline_tokens WHERE token_type = 'legacy_non_expiring' ORDER BY shop ASC")
      .all<TokenDbRow>();
    return (res.results ?? []).map((r) => rowToRecord(r, this.cipher));
  }

  async listDueForRefresh(cutoffMs: number): Promise<ShopTokenRecord[]> {
    const res = await this.db
      .prepare(`
        SELECT * FROM shopify_offline_tokens
        WHERE token_type = 'expiring'
          AND status = 'active'
          AND access_token_expires_at IS NOT NULL
          AND access_token_expires_at <= ?
        ORDER BY access_token_expires_at ASC
      `)
      .bind(cutoffMs)
      .all<TokenDbRow>();
    return (res.results ?? []).map((r) => rowToRecord(r, this.cipher));
  }

  async listByStatus(status: TokenStatus): Promise<ShopTokenRecord[]> {
    const res = await this.db
      .prepare('SELECT * FROM shopify_offline_tokens WHERE status = ? ORDER BY shop ASC')
      .bind(status)
      .all<TokenDbRow>();
    return (res.results ?? []).map((r) => rowToRecord(r, this.cipher));
  }

  async recordEvent(event: TokenEvent): Promise<void> {
    await this.db
      .prepare('INSERT INTO shopify_token_events (shop, event_type, detail, created_at) VALUES (?, ?, ?, ?)')
      .bind(event.shop, event.eventType, event.detail ?? null, event.createdAt)
      .run();
  }
}
