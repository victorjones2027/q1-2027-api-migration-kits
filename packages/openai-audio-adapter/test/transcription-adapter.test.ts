import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CompatibleHttpSttProvider,
  MockSttProvider,
  TranscriptionRouterAdapter,
  normalizeRawTranscription,
  toOpenAIVerboseJson,
  toSrt,
  toVtt,
} from '../src/index.ts';

const dummyFile = {
  data: new Uint8Array([0x01, 0x02, 0x03]),
  filename: 'clip.mp3',
  mimeType: 'audio/mpeg',
};

test('normalizeRawTranscription converts millisecond utterances and flattens speaker words', () => {
  const normalized = normalizeRawTranscription(
    {
      language: 'en',
      timestampUnit: 'milliseconds',
      utterances: [
        {
          start: 0,
          end: 1500,
          text: 'First turn.',
          speaker: 'A',
          words: [
            { text: 'First', start: 0, end: 600, confidence: 0.99 },
            { text: 'turn.', start: 650, end: 1500, confidence: 0.95 },
          ],
        },
        {
          start: 1600,
          end: 3100,
          text: 'Second turn.',
          speaker: 'B',
        },
      ],
    },
    {
      task: 'transcribe',
      provider: 'vendor-stt',
      originalModel: 'whisper-1',
      targetLanguage: null,
      requestedGranularities: ['word', 'segment'],
      requestedDiarization: true,
      capabilities: { wordTimestamps: true, segments: true, diarization: true, nativeTranslation: false },
      latencyMs: 120,
      fallbackUsed: false,
    },
  );

  assert.equal(normalized.duration, 3.1);
  assert.deepEqual(normalized.speakers, ['A', 'B']);
  assert.equal(normalized.words.length, 2);
  assert.equal(normalized.words[1]?.end, 1.5);
  assert.equal(normalized.words[0]?.speaker, 'A');
  assert.equal(normalized.warnings.length, 0);

  const srt = toSrt(normalized);
  assert.match(srt, /00:00:00,000 --> 00:00:01,500/);
  assert.match(srt, /\[A\] First turn\./);

  const vtt = toVtt(normalized);
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:00:01\.600 --> 00:00:03\.100/);
  assert.match(vtt, /<v B>Second turn\./);

  const verbose = toOpenAIVerboseJson(normalized);
  assert.equal(verbose.duration, 3.1);
});

test('TranscriptionRouterAdapter warns honestly when modern provider omits word timestamps or diarization', async () => {
  const plainProvider = new MockSttProvider({
    name: 'gpt-transcribe-plain',
    capabilities: { wordTimestamps: false, segments: false, diarization: false, nativeTranslation: false },
    transcribeFn: async () => ({ text: 'Plain text only.', language: 'en', model: 'gpt-transcribe' }),
  });

  const router = new TranscriptionRouterAdapter({ defaultProvider: plainProvider });
  const result = await router.createTranscription({
    file: dummyFile,
    model: 'whisper-1',
    timestamp_granularities: ['word', 'segment'],
    diarize: true,
  });

  assert.equal(result.words.length, 0);
  assert.equal(result.segments.length, 0);
  assert.equal(result.speakers.length, 0);
  assert.ok(result.warnings.some((w) => w.includes('2027-02-26')));
  assert.ok(result.warnings.some((w) => w.includes('word-level timestamps')));
  assert.ok(result.warnings.some((w) => w.includes('diarization')));
});

test('TranscriptionRouterAdapter synthesizes /v1/audio/translations preserving segment timing & speakers', async () => {
  const stt = new MockSttProvider({
    name: 'stt-no-translate',
    capabilities: { wordTimestamps: true, segments: true, diarization: true, nativeTranslation: false },
    transcribeFn: async () => ({
      language: 'es',
      duration: 4.0,
      segments: [
        { id: 0, start: 0, end: 2, text: 'Hola mundo', speaker: 'speaker_0' },
        { id: 1, start: 2, end: 4, text: 'Adios amigo', speaker: 'speaker_1' },
      ],
    }),
  });

  const dict: Record<string, string> = {
    'Hola mundo': 'Hello world',
    'Adios amigo': 'Goodbye friend',
  };

  const router = new TranscriptionRouterAdapter({
    defaultProvider: stt,
    textTranslator: async ({ text }) => dict[text] ?? text,
  });

  const translated = await router.createTranslation({
    file: dummyFile,
    model: 'whisper-1',
    targetLanguage: 'en',
  });

  assert.equal(translated.task, 'translate');
  assert.equal(translated.targetLanguage, 'en');
  assert.equal(translated.text, 'Hello world Goodbye friend');
  assert.equal(translated.segments[0]?.speaker, 'speaker_0');
  assert.equal(translated.segments[1]?.start, 2);
  assert.ok(translated.warnings.some((w) => w.includes('Synthesized translation')));
});

test('CompatibleHttpSttProvider sends multipart FormData and handles JSON response', async () => {
  let capturedContentType = '';
  let capturedModel = '';
  const provider = new CompatibleHttpSttProvider({
    baseUrl: 'https://stt.vendor.example',
    apiKey: 'stt-secret-key',
    modelMap: { 'whisper-1': 'whisper-large-v3' },
    fetchImpl: async (_url, init) => {
      assert.ok(init?.body instanceof FormData);
      capturedModel = String(init.body.get('model') ?? '');
      capturedContentType = init.body.get('response_format') ? String(init.body.get('response_format')) : '';
      return new Response(
        JSON.stringify({ text: 'ok', language: 'en', duration: 1.0, words: [{ word: 'ok', start: 0, end: 0.5 }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const router = new TranscriptionRouterAdapter({ defaultProvider: provider });
  const res = await router.createTranscription({
    file: dummyFile,
    model: 'whisper-1',
    response_format: 'verbose_json',
    timestamp_granularities: ['word'],
  });

  assert.equal(capturedModel, 'whisper-large-v3');
  assert.equal(capturedContentType, 'verbose_json');
  assert.equal(res.words.length, 1);
});
