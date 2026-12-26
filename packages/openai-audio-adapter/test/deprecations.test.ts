import assert from 'node:assert/strict';
import test from 'node:test';
import {
  daysUntilShutdown,
  lookupAudioDeprecation,
  scanSourceForAudioDeprecations,
} from '../src/index.ts';

test('lookupAudioDeprecation matches exact models, snapshots, and translation endpoint', () => {
  assert.equal(lookupAudioDeprecation('tts-1')?.shutdownDate, '2027-01-06');
  assert.equal(lookupAudioDeprecation('tts-1-hd')?.shutdownDate, '2027-01-06');
  assert.equal(lookupAudioDeprecation('gpt-4o-mini-tts-2025-12-15')?.shutdownDate, '2027-01-06');
  assert.equal(lookupAudioDeprecation('gpt-4o-mini-tts-2026-01-01')?.shutdownDate, '2027-01-06');
  assert.equal(lookupAudioDeprecation('whisper-1')?.shutdownDate, '2027-02-26');
  assert.equal(lookupAudioDeprecation('gpt-4o-transcribe-diarize')?.shutdownDate, '2027-02-26');
  assert.equal(lookupAudioDeprecation('/v1/audio/translations')?.shutdownDate, '2027-02-26');
  assert.equal(lookupAudioDeprecation('gpt-transcribe'), null);
});

test('daysUntilShutdown classifies urgency tiers cleanly', () => {
  const tts = lookupAudioDeprecation('tts-1')!;
  const stt = lookupAudioDeprecation('whisper-1')!;
  const now = new Date('2026-12-26T00:00:00Z');
  assert.deepEqual(daysUntilShutdown(tts, now), { daysRemaining: 11, urgency: 'critical' });
  assert.equal(daysUntilShutdown(stt, now).urgency, 'upcoming');
});

test('scanSourceForAudioDeprecations avoids double-reporting overlapping matches', () => {
  const sample = [
    `const model = "tts-1-hd";`,
    `const url = "https://api.openai.com/v1/audio/translations";`,
    `const stt = "gpt-4o-transcribe-diarize";`,
    `const safe = "gpt-transcribe";`,
  ].join('\n');

  const findings = scanSourceForAudioDeprecations(sample, 'sample.ts');
  assert.equal(findings.length, 3);
  assert.deepEqual(
    findings.map((f) => [f.line, f.match]),
    [
      [1, 'tts-1-hd'],
      [2, '/v1/audio/translations'],
      [3, 'gpt-4o-transcribe-diarize'],
    ],
  );
});
