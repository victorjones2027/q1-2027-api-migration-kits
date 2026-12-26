import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AudioAdapterError,
  CompatibleHttpTtsProvider,
  MockTtsProvider,
  RealtimeBridgeTtsProvider,
  SpeechRouterAdapter,
  encodePcm16ToWav,
} from '../src/index.ts';

test('SpeechRouterAdapter routes deprecated tts-1 to primary, retries 429, and falls back on outage', async () => {
  const warnings: string[] = [];
  const primary = new MockTtsProvider({
    name: 'flaky-primary',
    handler: async () => {
      throw new AudioAdapterError('down', {
        code: 'http_503',
        provider: 'flaky-primary',
        status: 503,
        retryable: true,
      });
    },
  });
  const backup = new MockTtsProvider({ name: 'healthy-backup' });

  const router = new SpeechRouterAdapter({
    defaultProvider: primary,
    fallbackProviders: [backup],
    retry: { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} },
    onDeprecationWarning: (w) => warnings.push(w),
  });

  const res = await router.createSpeech({
    model: 'tts-1',
    voice: 'alloy',
    input: 'Hello world',
    response_format: 'mp3',
  });

  assert.equal(primary.calls, 2);
  assert.equal(backup.calls, 1);
  assert.equal(res.provider, 'healthy-backup');
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.contentType, 'audio/mpeg');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /2027-01-06/);
});

test('CompatibleHttpTtsProvider remaps model & voice and strips secrets on error', async () => {
  let capturedBody: Record<string, unknown> = {};
  const provider = new CompatibleHttpTtsProvider({
    baseUrl: 'https://tts.vendor.example',
    apiKey: 'secret-vendor-key-1234',
    modelMap: { 'tts-1-hd': 'vendor-hd-v2' },
    voiceMap: { nova: 'voice_claire' },
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://tts.vendor.example/v1/audio/speech');
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    },
  });

  const router = new SpeechRouterAdapter({ defaultProvider: provider });
  const res = await router.createSpeech({
    model: 'tts-1-hd',
    voice: 'nova',
    input: 'Testing remapping',
    response_format: 'wav',
    speed: 1.25,
  });

  assert.equal(capturedBody.model, 'vendor-hd-v2');
  assert.equal(capturedBody.voice, 'voice_claire');
  assert.equal(capturedBody.speed, 1.25);
  assert.equal(res.model, 'vendor-hd-v2');
  assert.equal(res.audio.byteLength, 4);

  const failing = new CompatibleHttpTtsProvider({
    baseUrl: 'https://tts.vendor.example',
    apiKey: 'secret-vendor-key-1234',
    fetchImpl: async () => new Response('Bad key secret-vendor-key-1234', { status: 401 }),
  });
  await assert.rejects(
    () =>
      failing.synthesize({
        model: 'tts-1',
        voice: 'alloy',
        input: 'hi',
        response_format: 'mp3',
        speed: 1,
      }),
    (err: unknown) => {
      assert.ok(err instanceof AudioAdapterError);
      assert.equal(err.message.includes('secret-vendor-key-1234'), false);
      return true;
    },
  );
});

test('RealtimeBridgeTtsProvider wraps PCM16 chunks into valid RIFF/WAV header', async () => {
  const chunk1 = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
  const chunk2 = new Uint8Array([0x04, 0x05, 0x06, 0x07]);
  const provider = new RealtimeBridgeTtsProvider({
    realtimeModel: 'gpt-realtime-2.1-mini',
    transport: {
      async synthesizePcm16() {
        return { pcmChunks: [chunk1, chunk2], sampleRateHz: 24_000, channels: 1 };
      },
    },
  });

  const router = new SpeechRouterAdapter({ defaultProvider: provider });
  const wav = await router.createSpeech({
    model: 'gpt-4o-mini-tts',
    voice: 'coral',
    input: 'Realtime bridge test',
    response_format: 'wav',
  });

  assert.equal(wav.model, 'gpt-realtime-2.1-mini');
  assert.equal(wav.contentType, 'audio/wav');
  assert.equal(wav.audio.byteLength, 44 + 8);
  assert.equal(new TextDecoder().decode(wav.audio.slice(0, 4)), 'RIFF');
  assert.equal(new TextDecoder().decode(wav.audio.slice(8, 12)), 'WAVE');
  assert.equal(encodePcm16ToWav([chunk1], 16_000).byteLength, 48);

  await assert.rejects(
    () =>
      router.createSpeech({
        model: 'gpt-4o-mini-tts',
        voice: 'coral',
        input: 'Unsupported format check',
        response_format: 'mp3',
      }),
    (err: unknown) => err instanceof AudioAdapterError && err.code === 'unsupported_format',
  );
});

test('SpeechRouterAdapter rejects invalid speed and empty text', async () => {
  const router = new SpeechRouterAdapter({ defaultProvider: new MockTtsProvider() });
  await assert.rejects(
    () => router.createSpeech({ model: 'tts-1', voice: 'alloy', input: '   ' }),
    AudioAdapterError,
  );
  await assert.rejects(
    () => router.createSpeech({ model: 'tts-1', voice: 'alloy', input: 'ok', speed: 5.0 }),
    AudioAdapterError,
  );
});
