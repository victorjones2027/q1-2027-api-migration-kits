import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.ts';

test('CLI list-deprecations and check-models run cleanly', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.tmp-cli-test-'));
  const captured: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    captured.push(args.map(String).join(' '));
  };
  try {
    const sampleFile = join(dir, 'app.ts');
    writeFileSync(sampleFile, `fetch('/v1/audio/speech', { body: JSON.stringify({ model: 'tts-1' }) });\n`);

    assert.equal(await runCli(['list-deprecations', '--json']), 0);
    assert.equal(await runCli(['check-models', dir, '--json']), 0);

    const depList = JSON.parse(captured[0] ?? '[]') as Array<{ id: string }>;
    assert.ok(depList.some((d) => d.id === 'tts-1'));
    assert.ok(depList.some((d) => d.id === 'whisper-1'));

    const scanResult = JSON.parse(captured[1] ?? '{}') as { findings: Array<{ match: string }> };
    assert.equal(scanResult.findings.length, 1);
    assert.equal(scanResult.findings[0]?.match, 'tts-1');
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});
