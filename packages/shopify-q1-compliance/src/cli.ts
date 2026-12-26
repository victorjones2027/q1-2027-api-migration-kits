#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  detectStorefrontScriptTags,
  fetchAndScanStorefront,
  formatScanReport,
} from './script-tag-detector.ts';
import {
  SHOPIFY_OFFLINE_TOKENS_SCHEMA_SQL,
  SqliteTokenStore,
} from './token-store.ts';

function printUsage(): void {
  console.log(`shopify-q1-compliance CLI (zero-dependency Node 22)

Usage:
  shopify-q1-scan scan-html --file <path> [--json]
  shopify-q1-scan scan-html --url <https://store.example> [--json]
  shopify-q1-scan schema
  shopify-q1-scan audit-db --db <path> [--skew-minutes <n>] [--json]
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

export async function runCli(argv: string[]): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);
  const asJson = rest.includes('--json');

  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage();
    return 0;
  }

  if (cmd === 'schema') {
    process.stdout.write(SHOPIFY_OFFLINE_TOKENS_SCHEMA_SQL);
    return 0;
  }

  if (cmd === 'scan-html') {
    const file = getFlagValue(rest, '--file');
    const url = getFlagValue(rest, '--url');
    if ((!file && !url) || (file && url)) {
      console.error('Provide exactly one of --file <path> or --url <https://...>.');
      return 2;
    }

    const report = file
      ? detectStorefrontScriptTags(readFileSync(file, 'utf8'), file)
      : await fetchAndScanStorefront(url!);

    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatScanReport(report));
    }
    return 0;
  }

  if (cmd === 'audit-db') {
    const dbPath = getFlagValue(rest, '--db');
    if (!dbPath) {
      console.error('Missing required --db <path>.');
      return 2;
    }
    const skewRaw = getFlagValue(rest, '--skew-minutes');
    const skewMinutes = skewRaw ? Number(skewRaw) : 15;
    if (!Number.isFinite(skewMinutes) || skewMinutes < 0) {
      console.error('--skew-minutes must be a non-negative number.');
      return 2;
    }

    const store = new SqliteTokenStore(dbPath);
    try {
      store.migrate();
      const cutoffMs = Date.now() + skewMinutes * 60_000;
      const legacy = store.listLegacy().map((r) => ({ shop: r.shop, updatedAt: r.updatedAt }));
      const due = store.listDueForRefresh(cutoffMs).map((r) => ({
        shop: r.shop,
        accessTokenExpiresAt: r.accessTokenExpiresAt,
      }));
      const reauth = store.listByStatus('reauth_required').map((r) => ({
        shop: r.shop,
        lastErrorCode: r.lastErrorCode,
        lastErrorAt: r.lastErrorAt,
      }));
      const summary = {
        dbPath,
        checkedAt: new Date().toISOString(),
        legacyNonExpiringCount: legacy.length,
        dueForRefreshCount: due.length,
        reauthRequiredCount: reauth.length,
        legacy,
        dueForRefresh: due,
        reauthRequired: reauth,
      };
      if (asJson) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(`Shopify Token DB Audit — ${dbPath}`);
        console.log(`  Legacy non-expiring (deadline 2027-01-01): ${legacy.length}`);
        console.log(`  Expiring due for refresh (<=${skewMinutes}m): ${due.length}`);
        console.log(`  Requires merchant re-auth: ${reauth.length}`);
      }
      return 0;
    } finally {
      store.close();
    }
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
