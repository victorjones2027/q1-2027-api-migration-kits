import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ExpiringTokenManager,
  MemoryTokenStore,
  ShopifyOAuthError,
  type ShopTokenRecord,
} from '../src/index.ts';

function seedExpiring(
  store: MemoryTokenStore,
  shop: string,
  nowMs: number,
  overrides?: Partial<ShopTokenRecord>,
): void {
  store.upsert({
    shop,
    tokenType: 'expiring',
    accessToken: 'shpat_initial',
    refreshToken: 'shprt_initial',
    scope: 'read_orders',
    accessTokenExpiresAt: nowMs + 60_000, // inside default 5-min skew window -> triggers refresh
    refreshTokenExpiresAt: nowMs + 7_000_000_000,
    status: 'active',
    version: 1,
    lastRotatedAt: nowMs - 3_500_000,
    lastErrorCode: null,
    lastErrorAt: null,
    createdAt: nowMs - 3_500_000,
    updatedAt: nowMs - 3_500_000,
    ...overrides,
  });
}

test('ExpiringTokenManager deduplicates concurrent refreshes for the same shop', async () => {
  const store = new MemoryTokenStore();
  const nowMs = 1_798_000_000_000;
  seedExpiring(store, 'race-store.myshopify.com', nowMs);

  let fetchCalls = 0;
  const manager = new ExpiringTokenManager({
    clientId: 'cid',
    clientSecret: 'csec',
    store,
    now: () => nowMs,
    fetchImpl: async (_url, init) => {
      fetchCalls++;
      const body = new URLSearchParams(String(init?.body ?? ''));
      assert.equal(body.get('grant_type'), 'refresh_token');
      assert.equal(body.get('refresh_token'), 'shprt_initial');
      await new Promise((r) => setTimeout(r, 30));
      return new Response(
        JSON.stringify({
          access_token: 'shpat_rotated_1',
          refresh_token: 'shprt_rotated_1',
          expires_in: 3600,
          refresh_token_expires_in: 7_776_000,
        }),
        { status: 200 },
      );
    },
  });

  const results = await Promise.all(
    Array.from({ length: 12 }, () => manager.getValidAccessToken('race-store.myshopify.com')),
  );

  assert.equal(fetchCalls, 1);
  assert.equal(manager.inFlightCount, 0);
  for (const r of results) {
    assert.equal(r.accessToken, 'shpat_rotated_1');
    assert.equal(r.refreshed, true);
  }
  assert.equal(store.get('race-store.myshopify.com')?.refreshToken, 'shprt_rotated_1');
  assert.equal(store.get('race-store.myshopify.com')?.version, 2);
});

test('ExpiringTokenManager refreshes different shops in parallel without blocking', async () => {
  const store = new MemoryTokenStore();
  const nowMs = 1_798_000_000_000;
  seedExpiring(store, 'shop-a.myshopify.com', nowMs);
  seedExpiring(store, 'shop-b.myshopify.com', nowMs);

  let active = 0;
  let maxActive = 0;
  const manager = new ExpiringTokenManager({
    clientId: 'cid',
    clientSecret: 'csec',
    store,
    now: () => nowMs,
    fetchImpl: async (url) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 25));
      active--;
      const label = String(url).includes('shop-a') ? 'a' : 'b';
      return new Response(
        JSON.stringify({
          access_token: `shpat_${label}`,
          refresh_token: `shprt_${label}`,
          expires_in: 3600,
          refresh_token_expires_in: 7_776_000,
        }),
        { status: 200 },
      );
    },
  });

  const [a, b] = await Promise.all([
    manager.getValidAccessToken('shop-a.myshopify.com'),
    manager.getValidAccessToken('shop-b.myshopify.com'),
  ]);

  assert.equal(maxActive, 2);
  assert.equal(a.accessToken, 'shpat_a');
  assert.equal(b.accessToken, 'shpat_b');
});

test('ExpiringTokenManager handles invalid_grant by marking reauth_required and halting retries', async () => {
  const store = new MemoryTokenStore();
  const nowMs = 1_798_000_000_000;
  seedExpiring(store, 'revoked.myshopify.com', nowMs);

  const notifications: string[] = [];
  let fetchCalls = 0;
  const manager = new ExpiringTokenManager({
    clientId: 'cid',
    clientSecret: 'csec',
    store,
    now: () => nowMs,
    onReauthRequired: ({ shop, code }) => {
      notifications.push(`${shop}:${code}`);
    },
    fetchImpl: async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    },
  });

  await assert.rejects(
    () => manager.getValidAccessToken('revoked.myshopify.com'),
    (err: unknown) => err instanceof ShopifyOAuthError && err.requiresReauth,
  );
  // Second call fails fast without hitting Shopify again.
  await assert.rejects(
    () => manager.getValidAccessToken('revoked.myshopify.com'),
    (err: unknown) => err instanceof ShopifyOAuthError && err.requiresReauth,
  );

  assert.equal(fetchCalls, 1);
  assert.equal(store.get('revoked.myshopify.com')?.status, 'reauth_required');
  assert.deepEqual(notifications, ['revoked.myshopify.com:invalid_grant']);
});

test('ExpiringTokenManager retries 5xx and gracefully serves unexpired cached token on outage', async () => {
  const store = new MemoryTokenStore();
  const nowMs = 1_798_000_000_000;
  seedExpiring(store, 'degraded.myshopify.com', nowMs, {
    accessTokenExpiresAt: nowMs + 120_000, // within refresh skew, but not hard-expired yet
  });

  let attempts = 0;
  let degradedCalled = false;
  const manager = new ExpiringTokenManager({
    clientId: 'cid',
    clientSecret: 'csec',
    store,
    now: () => nowMs,
    maxRetries: 2,
    baseBackoffMs: 1,
    sleep: async () => {},
    onDegraded: () => {
      degradedCalled = true;
    },
    fetchImpl: async () => {
      attempts++;
      return new Response('upstream error', { status: 503 });
    },
  });

  const res = await manager.getValidAccessToken('degraded.myshopify.com');
  assert.equal(attempts, 3);
  assert.equal(res.degraded, true);
  assert.equal(res.accessToken, 'shpat_initial');
  assert.equal(degradedCalled, true);
  // Original refresh token must stay intact!
  assert.equal(store.get('degraded.myshopify.com')?.refreshToken, 'shprt_initial');
});

test('ExpiringTokenManager resolves cross-worker CAS race safely', async () => {
  const store = new MemoryTokenStore();
  const nowMs = 1_798_000_000_000;
  seedExpiring(store, 'cluster.myshopify.com', nowMs);

  const manager = new ExpiringTokenManager({
    clientId: 'cid',
    clientSecret: 'csec',
    store,
    now: () => nowMs,
    fetchImpl: async () => {
      // Simulate another worker rotating the token in DB while this HTTP call was in flight.
      store.upsert({
        shop: 'cluster.myshopify.com',
        tokenType: 'expiring',
        accessToken: 'shpat_winner_worker',
        refreshToken: 'shprt_winner_worker',
        scope: 'read_orders',
        accessTokenExpiresAt: nowMs + 3_600_000,
        refreshTokenExpiresAt: nowMs + 7_776_000_000,
        status: 'active',
        version: 2,
        lastRotatedAt: nowMs,
        lastErrorCode: null,
        lastErrorAt: null,
        createdAt: nowMs - 3_500_000,
        updatedAt: nowMs,
      });
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    },
  });

  const res = await manager.getValidAccessToken('cluster.myshopify.com');
  assert.equal(res.accessToken, 'shpat_winner_worker');
  assert.equal(store.get('cluster.myshopify.com')?.status, 'active');
});

test('ExpiringTokenManager auto-migrates legacy tokens under lock when legacyPolicy=migrate', async () => {
  const store = new MemoryTokenStore();
  const nowMs = 1_798_000_000_000;
  store.upsert({
    shop: 'legacy.myshopify.com',
    tokenType: 'legacy_non_expiring',
    accessToken: 'shpat_old_forever',
    refreshToken: null,
    scope: 'read_products',
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    status: 'active',
    version: 1,
    lastRotatedAt: null,
    lastErrorCode: null,
    lastErrorAt: null,
    createdAt: nowMs - 10_000,
    updatedAt: nowMs - 10_000,
  });

  let exchangeCalls = 0;
  const manager = new ExpiringTokenManager({
    clientId: 'cid',
    clientSecret: 'csec',
    store,
    now: () => nowMs,
    legacyPolicy: 'migrate',
    fetchImpl: async () => {
      exchangeCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(
        JSON.stringify({
          access_token: 'shpat_expiring_new',
          refresh_token: 'shprt_expiring_new',
          expires_in: 3600,
          refresh_token_expires_in: 7_776_000,
        }),
        { status: 200 },
      );
    },
  });

  const [r1, r2] = await Promise.all([
    manager.getValidAccessToken('legacy.myshopify.com'),
    manager.getValidAccessToken('legacy.myshopify.com'),
  ]);

  assert.equal(exchangeCalls, 1);
  assert.equal(r1.migrated, true);
  assert.equal(r2.accessToken, 'shpat_expiring_new');
});
