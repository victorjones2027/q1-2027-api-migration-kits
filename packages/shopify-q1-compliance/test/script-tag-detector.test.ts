import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  detectStorefrontScriptTags,
  fetchAndScanStorefront,
  formatScanReport,
} from '../src/index.ts';
import { runCli } from '../src/cli.ts';

const fixtureDir = new URL('./fixtures/', import.meta.url);

test('detectStorefrontScriptTags extracts escaped asyncLoad URLs and classifies migration targets', () => {
  const html = readFileSync(new URL('storefront-with-asyncload.html', fixtureDir), 'utf8');
  const report = detectStorefrontScriptTags(html, 'demo-store.html', new Date('2026-12-26T00:00:00Z'));

  assert.equal(report.hasAsyncLoad, true);
  assert.equal(report.hasWebPixelsManager, true);
  assert.equal(report.riskLevel, 'high');
  assert.equal(report.shutdownDate, '2027-03-01');
  assert.equal(report.detectedScripts.length, 6);

  const byHost = new Map(report.detectedScripts.map((s) => [s.host, s]));
  assert.equal(byHost.get('cdn.judge.me')?.recommendedTarget, 'theme_app_embed');
  assert.equal(byHost.get('connect.facebook.net')?.recommendedTarget, 'web_pixel');
  assert.equal(byHost.get('www.googletagmanager.com')?.recommendedTarget, 'web_pixel');
  assert.equal(byHost.get('static.intercomcdn.com')?.recommendedTarget, 'theme_app_embed');
  assert.equal(byHost.get('app.unknown-vendor.example')?.recommendedTarget, 'manual_audit');
  assert.equal(byHost.get('cdn.example-pixel.com')?.source, 'cdn_script_tag');

  const formatted = formatScanReport(report);
  assert.match(formatted, /manually enable/i);
  assert.match(formatted, /no API to auto-enable/i);
});

test('detectStorefrontScriptTags reports clean HTML as riskLevel none', () => {
  const html = readFileSync(new URL('storefront-clean.html', fixtureDir), 'utf8');
  const report = detectStorefrontScriptTags(html, 'clean.html');
  assert.equal(report.hasAsyncLoad, false);
  assert.equal(report.riskLevel, 'none');
  assert.equal(report.detectedScripts.length, 0);
});

test('fetchAndScanStorefront blocks private/local hosts and scans remote responses', async () => {
  await assert.rejects(() => fetchAndScanStorefront('http://127.0.0.1:8080/'), /Refusing to fetch/);
  await assert.rejects(() => fetchAndScanStorefront('file:///etc/passwd'), /Unsupported URL scheme/);

  const html = readFileSync(new URL('storefront-with-asyncload.html', fixtureDir), 'utf8');
  const report = await fetchAndScanStorefront('https://demo-store.myshopify.com/', {
    fetchImpl: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(report.riskLevel, 'high');
});

test('CLI scan-html returns JSON report exit code 0', async () => {
  const filePath = new URL('storefront-with-asyncload.html', fixtureDir).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  try {
    const exitCode = await runCli(['scan-html', '--file', filePath, '--json']);
    assert.equal(exitCode, 0);
    const parsed = JSON.parse(lines.join('\n')) as { riskLevel: string; detectedScripts: unknown[] };
    assert.equal(parsed.riskLevel, 'high');
    assert.equal(parsed.detectedScripts.length, 6);
  } finally {
    console.log = origLog;
  }
});
