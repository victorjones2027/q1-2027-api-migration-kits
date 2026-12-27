# Q1 2027 API Migration Kits

Zero-dependency **Node.js 22 TypeScript** kits built for three hard Q1 2027 breaking deadlines across **Shopify** and **OpenAI Audio APIs** — runnable directly with native TypeScript type-stripping (`node --experimental-strip-types`) and `node --test`, with **no `npm install` required**.

## Verified Official Deadlines

| Area | Deadline | What Breaks | Official Source |
| --- | --- | --- | --- |
| **Shopify Expiring Offline Tokens** | **2027-01-01** delist / install block · **2027-01-15** admin warning · **2027-04-01** HTTP `403` | Public apps still using legacy non-expiring offline access tokens lose App Store listing and new installs | [Shopify Dev Changelog](https://shopify.dev/changelog/posts/expiring-offline-access-tokens-required-for-all-public-apps-as-of-january-1-2027) |
| **Shopify Storefront Script Tags** | **2026-10-01** create/update frozen · **2027-03-01** injection stopped | Existing Script Tags (`asyncLoad()`) stop loading JavaScript on online stores; must move to Theme App Extension (App Embed) or Web Pixels API | [Shopify Dev Changelog](https://shopify.dev/changelog/posts/online-store-script-tags-deprecation) |
| **OpenAI TTS (`/v1/audio/speech`)** | **2027-01-06** shutdown | `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` (including snapshots `2025-03-20` & `2025-12-15`) retire — requires moving off `/v1/audio/speech` to Realtime API or a compatible TTS backend | [OpenAI Deprecations](https://developers.openai.com/api/docs/deprecations) |
| **OpenAI STT & Audio Translations** | **2027-02-26** shutdown | `whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe`, `gpt-4o-transcribe-diarize`, and `/v1/audio/translations` retire — breaks word-level timestamps, speaker diarization, SRT/VTT, and direct file translation | [OpenAI Deprecations](https://developers.openai.com/api/docs/deprecations) |

---

## Packages

### 1. [`packages/shopify-q1-compliance`](packages/shopify-q1-compliance)
- `migrateToExpiringToken()` & `batchMigrateLegacyTokens()` — RFC 8693 token exchange (`expiring=1`) with strict `.myshopify.com` validation, secret redaction, and atomic store persistence.
- `ExpiringTokenManager` — Per-shop in-flight deduplication lock preventing single-use `refresh_token` race conditions, optimistic CAS (`version` + `refresh_token`) across workers, exponential backoff with `Retry-After`, and safe `invalid_grant` degradation (`reauth_required`).
- Storage & encryption — Standard SQLite / Cloudflare D1 DDL (`migrations/0001_shopify_offline_tokens.sql`), `SqliteTokenStore` (`node:sqlite`), `D1TokenStore`, `MemoryTokenStore`, and `createAesGcmCipher()` (AES-256-GCM at rest).
- Storefront ScriptTag static detector CLI (`scan-html --file|--url [--json]`, `schema`, `audit-db --db <path>`) + minimal Theme App Embed & Web Pixel scaffolds.
  - **Honest platform note:** Merchants **must manually enable** Theme App Embeds inside `Online Store → Themes → Customize → App embeds`. Shopify exposes **no API** to auto-enable an App Embed.

### 2. [`packages/openai-audio-adapter`](packages/openai-audio-adapter)
- `SpeechRouterAdapter` — Drop-in `/v1/audio/speech` abstraction with validation, per-model routing, ordered fallback chain, deprecation warnings, retries, and sliding-window RPM + concurrency limiting (`AudioRateLimiter`).
  - Built-in providers: `MockTtsProvider`, `CompatibleHttpTtsProvider`, and `RealtimeBridgeTtsProvider` (PCM16 → RIFF/WAV framing for Realtime transports like `gpt-realtime-2.1-mini`).
- `TranscriptionRouterAdapter` — Drop-in `/v1/audio/transcriptions` and `/v1/audio/translations` layer normalizing Whisper `verbose_json`, diarized JSON, millisecond `utterances`, and plain `{ text }` into one schema with explicit missing-capability warnings (never fabricates fake timestamps), plus `toOpenAIVerboseJson()`, `toSrt()`, and `toVtt()`.
- Static scanner CLI (`list-deprecations [--json]`, `check-models <file-or-dir> [--json]`).

---

## Quick Start

```bash
git clone https://github.com/victorjones2027/q1-2027-api-migration-kits.git
cd q1-2027-api-migration-kits

# Requires Node.js >= 22.12 (tested on v22.23.5) — zero npm install needed
npm test

# Shopify CLIs
npm run shopify:cli -- scan-html --file packages/shopify-q1-compliance/test/fixtures/storefront-with-asyncload.html
npm run shopify:cli -- schema

# OpenAI Audio CLIs
npm run openai:cli -- list-deprecations
npm run openai:cli -- check-models ./path/to/your/app
```

---

## Latest Test Run Summary

Verified on **Node v22.23.5** (`npm test`, zero npm dependencies):

```text
# tests 32
# suites 0
# pass 32
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1037.3849
```

Covered suites:
- `packages/shopify-q1-compliance`: `token-migration.test.ts`, `token-manager.test.ts`, `token-store.test.ts`, `script-tag-detector.test.ts` (including AES-256-GCM encryption at rest, D1 adapter, 12-way concurrent refresh lock, cross-worker CAS race recovery, `invalid_grant` degradation, escaped `asyncLoad` detection, and `audit-db` zero-leak check).
- `packages/openai-audio-adapter`: `deprecations.test.ts`, `resilience.test.ts`, `speech-adapter.test.ts`, `transcription-adapter.test.ts`, `cli.test.ts` (including `Retry-After` backoff, RPM + concurrency limiter, Realtime PCM16→WAV framing, fallback routing, millisecond utterance normalization, honest missing-capability warnings, and `transcribe + textTranslator` segment-preserving translation).

---

## Fixed-Price Async PR Migration Service

Need this wired directly into your production repo before the Q1 2027 cutoffs without spending days chasing token races, ScriptTag loaders, or subtitle/diarization regressions?

| Package | Scope | Price (USD) | Turnaround | Checkout |
| --- | --- | --- | --- | --- |
| **Production Setup Pack & Priority Support** | Deployment checklist, config review & same-day async Q&A | **$49** | Same day | [Pay via Creem →](https://www.creem.io/product/prod_wruZuMHHoLCgZgMmSAb58) |
| **Done-For-You Migration Sprint (Async PR)** | Adapter wiring, automated tests & rollback runbook | **$149** | 72h | [Pay via Creem →](https://www.creem.io/product/prod_5aRRJnZCU4jIUqDwNRQKH) |
| **Shopify Q1 Compliance PR (Full)** | Expiring offline token exchange + locked `refresh_token` rotation + SQLite/D1 migration + `reauth_required` handling, and/or ScriptTag → Theme App Embed / Web Pixel scaffold + automated tests | **$249 – $499** | 48–72h | Email invoice |
| **OpenAI Audio Adapter PR (Full)** | Legacy `/v1/audio/speech` (`tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`) and/or `whisper-1` / `/v1/audio/translations` migration onto Realtime or compatible provider with retry/rate-limit & schema parity tests | **$199 – $349** | 48–72h | Email invoice |

- **100% async pull-request delivery** — zero live calls, zero video meetings, zero ongoing retainers.
- **Payment methods (USD fiat only):** Creem Instant Checkout (cards / Apple Pay / Google Pay) · PayPal Invoice · Payoneer · Upwork Direct Contracts.
- **Contact:** [victorjones2027@gmail.com](mailto:victorjones2027@gmail.com) — subject: `Q1 2027 Migration PR - <repo or app name>`

## Security

- Never commit Shopify `client_secret`, access/refresh tokens, or provider API keys.
- All error builders redact known secrets and `shpat_`/`shprt_`/`sk-` token patterns.
- `createAesGcmCipher()` encrypts tokens at rest before writing to SQLite or Cloudflare D1.

## License

MIT — see [LICENSE](LICENSE).
