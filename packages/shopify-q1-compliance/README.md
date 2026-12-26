# `@q1-2027-migration-kits/shopify-q1-compliance`

Zero-dependency Node 22 TypeScript kit covering Shopify's two Q1 2027 breaking changes:

1. **Expiring Offline Access Tokens** ([official changelog](https://shopify.dev/changelog/posts/expiring-offline-access-tokens-required-for-all-public-apps-as-of-january-1-2027))
   - **2027-01-01:** Non-compliant public apps are delisted and blocked from new installs.
   - **2027-01-15:** Merchant Admin warnings begin appearing.
   - **2027-04-01:** Legacy non-expiring offline tokens fail with HTTP `403`.
2. **Online Store Script Tags Deprecation** ([official changelog](https://shopify.dev/changelog/posts/online-store-script-tags-deprecation))
   - **2026-10-01:** `scriptTagCreate` / `scriptTagUpdate` (GraphQL & REST `POST`/`PUT`) frozen.
   - **2027-03-01:** Shopify stops injecting existing Script Tags into storefronts entirely.

---

## Included Components

- `migrateToExpiringToken()` & `batchMigrateLegacyTokens()` — RFC 8693 token exchange (`expiring=1`) against `POST https://{shop}/admin/oauth/access_token`, strict `.myshopify.com` validation, secret redaction in error messages, immediate store persistence.
- `ExpiringTokenManager` — Concurrency-safe single-use `refresh_token` rotation with:
  - Per-shop in-flight promise deduplication lock (`Map<shop, Promise>`).
  - Optimistic compare-and-swap (`version` + `refresh_token`) for multi-worker deployments.
  - Exponential backoff + `Retry-After` handling for `429` / `5xx`.
  - Graceful degradation on `invalid_grant` / expired refresh tokens (marks `reauth_required` and invokes `onReauthRequired` without infinite retry storms).
- `SqliteTokenStore` (`node:sqlite`), `D1TokenStore` (Cloudflare D1 compatible, zero SDK dep), `MemoryTokenStore`, and `createAesGcmCipher()` for encrypting tokens at rest (`migrations/0001_shopify_offline_tokens.sql`).
- `detectStorefrontScriptTags()` & CLI (`src/cli.ts`) — Static HTML detector for `asyncLoad()` and Script Tag loader URLs, categorizing targets into **Web Pixels API** vs **Theme App Extension (App Embed)** vs **manual audit**.
- Minimal scaffolds under `scaffolds/theme-app-embed/` and `scaffolds/web-pixel/`.

> **Important Note on Theme App Embeds:** Migrating a storefront UI ScriptTag to a Theme App Extension requires **the merchant to manually enable the App Embed toggle** inside `Online Store → Themes → Customize → App embeds`. Shopify does **not** expose any Admin API to automatically activate an App Embed on a merchant's theme. You can reduce friction with a deep link to the theme editor (`activateAppId`), but you cannot bypass manual activation.

---

## Quick Usage

```ts
import {
  ExpiringTokenManager,
  SqliteTokenStore,
  createAesGcmCipher,
  migrateToExpiringToken,
} from './src/index.ts';

const store = new SqliteTokenStore({
  path: './tokens.db',
  cipher: createAesGcmCipher(process.env.TOKEN_ENC_KEY_HEX!), // 64 hex chars (32 bytes)
});
store.migrate();

// One-time exchange of an existing legacy non-expiring offline token (invalidates the old token!)
await migrateToExpiringToken({
  shop: 'example-store.myshopify.com',
  clientId: process.env.SHOPIFY_API_KEY!,
  clientSecret: process.env.SHOPIFY_API_SECRET!,
  subjectToken: legacyAccessToken,
  store,
});

// Concurrency-safe token access with automatic rotation
const tokens = new ExpiringTokenManager({
  clientId: process.env.SHOPIFY_API_KEY!,
  clientSecret: process.env.SHOPIFY_API_SECRET!,
  store,
  onReauthRequired: async ({ shop, code }) => {
    console.warn(`Prompt merchant to reopen embedded app: ${shop} (${code})`);
  },
});

const { accessToken } = await tokens.getValidAccessToken('example-store.myshopify.com');
```

### CLI Examples

```bash
# Scan a saved storefront HTML snapshot
node --experimental-strip-types src/cli.ts scan-html --file test/fixtures/storefront-with-asyncload.html

# Scan a live public storefront URL
node --experimental-strip-types src/cli.ts scan-html --url https://example-store.myshopify.com --json

# Print SQLite / Cloudflare D1 migration DDL
node --experimental-strip-types src/cli.ts schema

# Audit a token DB without printing any plaintext tokens
node --experimental-strip-types src/cli.ts audit-db --db ./tokens.db --json
```
