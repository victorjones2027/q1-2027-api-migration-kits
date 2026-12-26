export {
  OPENAI_AUDIO_DEPRECATIONS,
  daysUntilShutdown,
  lookupAudioDeprecation,
  scanSourceForAudioDeprecations,
} from './deprecations.ts';

export {
  AudioRateLimiter,
  isRetryableError,
  isRetryableStatus,
  parseRetryAfterMs,
  sanitizeSecretText,
  withRetry,
} from './resilience.ts';

export {
  CompatibleHttpTtsProvider,
  MockTtsProvider,
  RealtimeBridgeTtsProvider,
  SpeechRouterAdapter,
  contentTypeForSpeechFormat,
  encodePcm16ToWav,
} from './speech-adapter.ts';

export {
  CompatibleHttpSttProvider,
  MockSttProvider,
  TranscriptionRouterAdapter,
  normalizeRawTranscription,
  toOpenAIVerboseJson,
  toSrt,
  toVtt,
} from './transcription-adapter.ts';

export { AudioAdapterError } from './types.ts';

export type {
  AudioApiCategory,
  AudioDeprecationEntry,
  AudioDeprecationFinding,
  AudioFileInput,
  AudioResponseFormat,
  FetchLike,
  NormalizedSegment,
  NormalizedTranscription,
  NormalizedWord,
  ProviderCapabilities,
  RateLimiterOptions,
  RawProviderTranscription,
  RealtimeAudioTransport,
  RetryOptions,
  SpeechFormat,
  SpeechProviderResult,
  SpeechRequest,
  SpeechResponse,
  SttProvider,
  TextTranslator,
  TimestampGranularity,
  TtsProvider,
  TranscriptionRequest,
  TranslationRequest,
} from './types.ts';
