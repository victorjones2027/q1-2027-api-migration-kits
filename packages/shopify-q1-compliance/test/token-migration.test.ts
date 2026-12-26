import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OFFLINE_TOKEN_TYPE,
  ShopifyOAuthError,
  TOKEN_EXCHANGE_GRANT,
  batchMigrateLegacyTokens,
  migrateToExpiringToken,
  normalizeShopDomain,
  MemoryTokenStore,
} from '../src/index.ts';

test('normalizeShopDomain normalizes valid domains and rejects unsafe inputs', () => {
  assert.equal(normalizeShopDomain('https://My-Store.myshopify.com/admin'), 'my-store.myshopify.com');
  assert.equal(normalizeShopDomain('  demo-123.myshopify.com  '), 'demo-123.myshopify.com');
  assert.throws(() => normalizeShopDomain('evil.example.com'), ShopifyOAuthError);
  assert.throws(() => normalizeShopDomain('sub.store.myshopify.com'), ShopifyOAuthError);
  assert.throws(() => normalizeShopDomain(''), ShopifyOAuthError);
});

test('migrateToExpiringToken sends expiring=1 RFC 8693 token exchange and persists record', async () => {
  const store = new MemoryTokenStore();
  let capturedUrl = '';
  let capturedBody = new URLSearchParams();
  const fakeNow = 1_798_000_000_000;

  const record = await migrateToExpiringToken({
    shop: 'https://acme-shop.myshopify.com',
    clientId: 'client_123',
    clientSecret: 'secret_abc',
    subjectToken: 'shpat_legacy_token_value',
    scopeFallback: 'read_products',
    store,
    now: () => fakeNow,
    fetchImpl: async (url, init) => {
      capturedUrl = String(url);
      capturedBody = new URLSearchParams(String(init?.body ?? ''));
      return new Response(
        JSON.stringify({
          access_token: 'shpat_new_expiring_01',
          refresh_token: 'shprt_new_refresh_01',
          expires_in: 3600,
          refresh_token_expires_in: 7_776_000,
          scope: 'read_products,write_orders',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  assert.equal(capturedUrl, 'https://acme-shop.myshopify.com/admin/oauth/access_token');
  assert.equal(capturedBody.get('grant_type'), TOKEN_EXCHANGE_GRANT);
  assert.equal(capturedBody.get('subject_token_type'), OFFLINE_TOKEN_TYPE);
  assert.equal(capturedBody.get('requested_token_type'), OFFLINE_TOKEN_TYPE);
  assert.equal(capturedBody.get('expiring'), '1');
  assert.equal(capturedBody.get('subject_token'), 'shpat_legacy_token_value');

  assert.equal(record.tokenType, 'expiring');
  assert.equal(record.accessToken, 'shpat_new_expiring_01');
  assert.equal(record.refreshToken, 'shprt_new_refresh_01');
  assert.equal(record.accessTokenExpiresAt, fakeNow + 3_600_000);
  assert.equal(record.refreshTokenExpiresAt, fakeNow + 7_776_000_000);
  assert.equal(store.get('acme-shop.myshopify.com')?.refreshToken, 'shprt_new_refresh_01');
  assert.equal(store.events[0]?.eventType, 'legacy_migrated');
});

test('migrateToExpiringToken rejects missing refresh_token and redacts secrets on error', async () => {
  await assert.rejects(
    () =>
      migrateToExpiringToken({
        shop: 'acme-shop.myshopify.com',
        clientId: 'client_123',
        clientSecret: 'super_secret_value_xyz',
        subjectToken: 'shpat_legacy_secret_999',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ access_token: 'shpat_still_legacy', scope: 'read_products' }),
            { status: 200 },
          ),
      }),
    (err: unknown) => {
      assert.ok(err instanceof ShopifyOAuthError);
      assert.equal(err.code, 'missing_refresh_token');
      return true;
    },
  );

  await assert.rejects(
    () =>
      migrateToExpiringToken({
        shop: 'acme-shop.myshopify.com',
        clientId: 'client_123',
        clientSecret: 'super_secret_value_xyz',
        subjectToken: 'shpat_legacy_secret_999',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error: 'invalid_client',
              error_description: 'Bad secret super_secret_value_xyz for shpat_legacy_secret_999',
            }),
            { status: 403 },
          ),
      }),
    (err: unknown) => {
      assert.ok(err instanceof ShopifyOAuthError);
      assert.equal(err.message.includes('super_secret_value_xyz'), false);
      assert.equal(err.message.includes('shpat_legacy_secret_999'), false);
      return true;
    },
  );
});

test('batchMigrateLegacyTokens skips already expiring shops and isolates failures', async () => {
  const store = new MemoryTokenStore();
  store.upsert({
    shop: 'already-done.myshopify.com',
    tokenType: 'expiring',
    accessToken: 'shpat_existing',
    refreshToken: 'shprt_existing',
    scope: 'read_products',
    accessTokenExpiresAt: Date.now() + 3_600_000,
    refreshTokenExpiresAt: Date.now() + 7_000_000_000,
    status: 'active',
    version: 1,
    lastRotatedAt: Date.now(),
    lastErrorCode: null,
    lastErrorAt: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const summary = await batchMigrateLegacyTokens(
    [
      { shop: 'already-done.myshopify.com', clientId: 'c', clientSecret: 's', subjectToken: 't1' },
      { shop: 'good-shop.myshopify.com', clientId: 'c', clientSecret: 's', subjectToken: 't2' },
      { shop: 'revoked-shop.myshopify.com', clientId: 'c', clientSecret: 's', subjectToken: 't3' },
      { shop: 'flaky-shop.myshopify.com', clientId: 'c', clientSecret: 's', subjectToken: 't4' },
    ],
    {
      store,
      concurrency: 2,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('good-shop')) {
          return new Response(
            JSON.stringify({
              access_token: 'shpat_good',
              refresh_token: 'shprt_good',
              expires_in: 3600,
              refresh_token_expires_in: 7_776_000,
            }),
            { status: 200 },
          );
        }
        if (u.includes('revoked-shop')) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }
        return new Response('temporary outage', { status: 503 });
      },
    },
  );

  assert.equal(summary.total, 4);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.migrated, 1);
  assert.equal(summary.failedReauth, 1);
  assert.equal(summary.failedTransient, 1);
  assert.equal(store.get('revoked-shop.myshopify.com')?.status, undefined); // not previously in store
  assert.equal(store.get('good-shop.myshopify.com')?.tokenType, 'expiring');
});
