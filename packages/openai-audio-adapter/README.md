# `@q1-2027-migration-kits/openai-audio-adapter`

Zero-dependency Node 22 TypeScript compatibility layer for OpenAI's Q1 2027 Audio API shutdowns ([official deprecations](https://developers.openai.com/api/docs/deprecations)):

- **2027-01-06:** `tts-1`, `tts-1-hd`, and `gpt-4o-mini-tts` (including snapshots `2025-03-20` and `2025-12-15`) shut down — breaking `/v1/audio/speech` unless migrated to Realtime API (`gpt-realtime-2.1-mini`) or a compatible TTS backend.
- **2027-02-26:** `whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe`, `gpt-4o-transcribe-diarize`, and `/v1/audio/translations` shut down — breaking word-level timestamps, speaker diarization, SRT/VTT outputs, and direct English file translation unless normalized explicitly.

---

## Included Components

- **Speech Compatibility Layer (`SpeechRouterAdapter`)**
  - Drop-in `/v1/audio/speech` contract with model/voice validation, per-model routing, ordered fallback chain, deprecation warnings, retries with `Retry-After`, and sliding-window RPM + concurrency limiting (`AudioRateLimiter`).
  - Built-in providers: `MockTtsProvider`, `CompatibleHttpTtsProvider` (any OpenAI-compatible HTTP TTS endpoint with model/voice remapping), and `RealtimeBridgeTtsProvider` (pluggable Realtime PCM16 transport with automatic RIFF/WAV framing).
- **Transcription & Translation Layer (`TranscriptionRouterAdapter`)**
  - Normalizes Whisper `verbose_json`, diarized JSON, millisecond-unit `utterances`, and plain `{ text }` payloads into one canonical `NormalizedTranscription` schema (`words[]`, `segments[]`, `speakers[]`, `duration`, `language`, `warnings[]`).
  - Never fabricates fake timestamps or speaker labels: emits explicit `warnings[]` when a target provider lacks word timestamps or diarization.
  - Formatters: `toOpenAIVerboseJson()`, `toSrt()`, `toVtt()`.
  - `/v1/audio/translations` compatibility: uses native `translate()` when available, or composes `transcribe()` + pluggable `textTranslator` while preserving segment timing and speaker labels.
- **Static Scanner CLI (`src/cli.ts`)**
  - `list-deprecations [--json]`
  - `check-models <file-or-dir> [--json]`

---

## Quick Usage

```ts
import {
  AudioRateLimiter,
  CompatibleHttpTtsProvider,
  SpeechRouterAdapter,
  TranscriptionRouterAdapter,
  CompatibleHttpSttProvider,
  toSrt,
} from './src/index.ts';

const tts = new SpeechRouterAdapter({
  defaultProvider: new CompatibleHttpTtsProvider({
    baseUrl: process.env.TTS_BASE_URL!,
    apiKey: process.env.TTS_API_KEY!,
    modelMap: { 'tts-1': 'custom-tts-fast', 'tts-1-hd': 'custom-tts-hq' },
  }),
  rateLimiter: new AudioRateLimiter({ requestsPerMinute: 60, maxConcurrent: 4 }),
  retry: { maxRetries: 2 },
});

const speech = await tts.createSpeech({
  model: 'tts-1',
  voice: 'alloy',
  input: 'Migration adapter online.',
  response_format: 'mp3',
});

const stt = new TranscriptionRouterAdapter({
  defaultProvider: new CompatibleHttpSttProvider({
    baseUrl: process.env.STT_BASE_URL!,
    apiKey: process.env.STT_API_KEY!,
    defaultModel: 'gpt-transcribe',
    capabilities: { wordTimestamps: false, segments: false, diarization: false, nativeTranslation: false },
  }),
  textTranslator: async ({ text, targetLanguage }) => translateWithYourLlm(text, targetLanguage),
});

const transcript = await stt.createTranscription({
  file: { data: audioBytes, filename: 'sample.mp3', mimeType: 'audio/mpeg' },
  model: 'whisper-1',
  timestamp_granularities: ['word', 'segment'],
});
console.log(toSrt(transcript));
```
