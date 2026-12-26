import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  D1TokenStore,
  SqliteTokenStore,
  createAesGcmCipher,
  type D1DatabaseLike,
  type ShopTokenRecord,
} from '../src/index.ts';

function makeRecord(overrides?: Partial<ShopTokenRecord>): ShopTokenRecord {
  const now = 1_798_000_000_000;
  return {
    shop: 'sqlite-store.myshopify.com',
    tokenType: 'expiring',
    accessToken: 'shpat_plain_access_token',
    refreshToken: 'shprt_plain_refresh_token',
    scope: 'read_products',
    accessTokenExpiresAt: now + 3_600_000,
    refreshTokenExpiresAt: now + 7_776_000_000,
    status: 'active',
    version: 1,
    lastRotatedAt: now,
    lastErrorCode: null,
    lastErrorAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('SqliteTokenStore encrypts tokens at rest with AES-256-GCM and supports CAS', () => {
  const key = randomBytes(32);
  const cipher = createAesGcmCipher(key);
  const store = new SqliteTokenStore({ path: ':memory:', cipher });
  try {
    store.migrate();
    const record = makeRecord();
    store.upsert(record);

    // Raw DB row must NOT contain plaintext tokens.
    const rawRow = store.db
      .prepare('SELECT access_token, refresh_token FROM shopify_offline_tokens WHERE shop = ?')
      .get(record.shop) as { access_token: string; refresh_token: string };
    assert.ok(rawRow.access_token.startsWith('v1:'));
    assert.equal(rawRow.access_token.includes('shpat_plain_access_token'), false);
    assert.equal(rawRow.refresh_token.includes('shprt_plain_refresh_token'), false);

    // Decrypted read matches.
    const loaded = store.get(record.shop);
    assert.deepEqual(loaded, record);

    // Wrong version CAS fails; matching CAS succeeds.
    const next = makeRecord({
      accessToken: 'shpat_rotated_v2',
      refreshToken: 'shprt_rotated_v2',
      version: 2,
    });
    assert.equal(store.compareAndSwap(record.shop, record.refreshToken, 99, next), false);
    assert.equal(store.compareAndSwap(record.shop, record.refreshToken, 1, next), true);
    assert.equal(store.get(record.shop)?.accessToken, 'shpat_rotated_v2');

    // Legacy & due queries
    store.upsert(
      makeRecord({
        shop: 'legacy-one.myshopify.com',
        tokenType: 'legacy_non_expiring',
        refreshToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
      }),
    );
    assert.equal(store.listLegacy().length, 1);
    assert.equal(store.listDueForRefresh(record.accessTokenExpiresAt! + 1000).length, 1);

    store.recordEvent({
      shop: record.shop,
      eventType: 'token_refreshed',
      detail: 'version=2',
      createdAt: record.updatedAt,
    });
    assert.equal(store.listEvents(record.shop).length, 1);

    store.markReauthRequired(record.shop, 'invalid_grant', record.updatedAt + 5000);
    assert.equal(store.listByStatus('reauth_required').length, 1);
  } finally {
    store.close();
  }
});

test('D1TokenStore works identically through minimal D1DatabaseLike interface', async () => {
  const backing = new SqliteTokenStore(':memory:');
  try {
    backing.migrate();
    const d1Like: D1DatabaseLike = {
      async exec(query: string) {
        backing.db.exec(query);
      },
      prepare(query: string) {
        let bound: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            bound = values;
            return stmt;
          },
          async first<T>() {
            const row = backing.db.prepare(query).get(...(bound as never[])) as T | undefined;
            return row ?? null;
          },
          async all<T>() {
            const rows = backing.db.prepare(query).all(...(bound as never[])) as T[];
            return { results: rows };
          },
          async run() {
            const res = backing.db.prepare(query).run(...(bound as never[]));
            return { success: true, meta: { changes: Number(res.changes) } };
          },
        };
        return stmt;
      },
    };

    const d1Store = new D1TokenStore({ db: d1Like, cipher: createAesGcmCipher(randomBytes(32)) });
    await d1Store.migrate();
    const rec = makeRecord({ shop: 'd1-shop.myshopify.com' });
    await d1Store.upsert(rec);
    const loaded = await d1Store.get('d1-shop.myshopify.com');
    assert.equal(loaded?.accessToken, rec.accessToken);

    const ok = await d1Store.compareAndSwap(
      rec.shop,
      rec.refreshToken,
      1,
      makeRecord({ shop: 'd1-shop.myshopify.com', accessToken: 'shpat_d1_v2', version: 2 }),
    );
    assert.equal(ok, true);
    assert.equal((await d1Store.get('d1-shop.myshopify.com'))?.version, 2);
  } finally {
    backing.close();
  }
});

test('ExpiringTokenManager CLI audit-db reports legacy and reauth counts without leaking tokens', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { runCli } = await import('../src/cli.ts');

  const dir = mkdtempSync(join(process.cwd(), '.tmp-shopify-cli-'));
  const dbPath = join(dir, 'tokens.db');
  const store = new SqliteTokenStore(dbPath);
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  try {
    store.migrate();
    store.upsert(
      makeRecord({
        shop: 'legacy-audit.myshopify.com',
        tokenType: 'legacy_non_expiring',
        accessToken: 'shpat_MUST_NOT_APPEAR',
        refreshToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
      }),
    );
    store.upsert(
      makeRecord({
        shop: 'reauth-audit.myshopify.com',
        accessToken: 'shpat_SECRET_TWO',
        refreshToken: 'shprt_SECRET_TWO',
        status: 'reauth_required',
        lastErrorCode: 'invalid_grant',
      }),
    );
    store.close();

    const code = await runCli(['audit-db', '--db', dbPath, '--json']);
    assert.equal(code, 0);
    const out = lines.join('\n');
    assert.equal(out.includes('shpat_MUST_NOT_APPEAR'), false);
    assert.equal(out.includes('shprt_SECRET_TWO'), false);
    const report = JSON.parse(out) as { legacyNonExpiringCount: number; reauthRequiredCount: number };
    assert.equal(report.legacyNonExpiringCount, 1);
    assert.equal(report.reauthRequiredCount, 1);
  } finally {
    console.log = origLog;
    try {
      store.close();
    } catch {
      // already closed
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
