export type AudioApiCategory = 'tts' | 'stt' | 'translation';

export type SpeechFormat = 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';

export type TimestampGranularity = 'word' | 'segment';

export type AudioResponseFormat = 'json' | 'text' | 'srt' | 'verbose_json' | 'vtt' | 'diarized_json';

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface AudioDeprecationEntry {
  id: string;
  kind: 'model' | 'endpoint';
  category: AudioApiCategory;
  shutdownDate: string; // YYYY-MM-DD
  affectedEndpoints: string[];
  replacementSummary: string;
  breakingNotes: string;
}

export interface AudioDeprecationFinding {
  file: string;
  line: number;
  column: number;
  match: string;
  entry: AudioDeprecationEntry;
  snippet: string;
}

export class AudioAdapterError extends Error {
  readonly code: string;
  readonly provider: string;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    options: {
      code: string;
      provider: string;
      status?: number;
      retryable?: boolean;
      retryAfterMs?: number;
      cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AudioAdapterError';
    this.code = options.code;
    this.provider = options.provider;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  signal?: AbortSignal;
  provider?: string;
}

export interface RateLimiterOptions {
  requestsPerMinute: number;
  maxConcurrent?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface SpeechRequest {
  model: string;
  input: string;
  voice: string;
  response_format?: SpeechFormat;
  speed?: number;
  instructions?: string;
  signal?: AbortSignal;
}

export interface SpeechProviderResult {
  audio: Uint8Array;
  contentType: string;
  format: SpeechFormat;
  model: string;
  voice: string;
  metadata?: Record<string, unknown>;
}

export interface TtsProvider {
  readonly name: string;
  synthesize(request: Required<Pick<SpeechRequest, 'model' | 'input' | 'voice' | 'response_format' | 'speed'>> & Pick<SpeechRequest, 'instructions' | 'signal'>): Promise<SpeechProviderResult>;
}

export interface SpeechResponse {
  audio: Uint8Array;
  contentType: string;
  format: SpeechFormat;
  provider: string;
  model: string;
  originalModel: string;
  voice: string;
  latencyMs: number;
  fallbackUsed: boolean;
  warnings: string[];
  metadata?: Record<string, unknown>;
}

export interface RealtimeAudioTransport {
  synthesizePcm16(params: {
    model: string;
    voice: string;
    input: string;
    speed: number;
    instructions?: string;
    signal?: AbortSignal;
  }): Promise<{ pcmChunks: Uint8Array[]; sampleRateHz: number; channels?: number }>;
}

export interface NormalizedWord {
  word: string;
  start: number;
  end: number;
  speaker?: string;
  confidence?: number;
}

export interface NormalizedSegment {
  id: number;
  start: number;
  end: number;
  text: string;
  speaker?: string;
  words?: NormalizedWord[];
  avgLogprob?: number;
  noSpeechProb?: number;
}

export interface ProviderCapabilities {
  wordTimestamps: boolean;
  segments: boolean;
  diarization: boolean;
  nativeTranslation: boolean;
}

export interface NormalizedTranscription {
  task: 'transcribe' | 'translate';
  text: string;
  language: string | null;
  targetLanguage: string | null;
  duration: number | null;
  provider: string;
  model: string;
  originalModel: string;
  timestampGranularities: TimestampGranularity[];
  words: NormalizedWord[];
  segments: NormalizedSegment[];
  speakers: string[];
  capabilities: ProviderCapabilities;
  warnings: string[];
  latencyMs: number;
  fallbackUsed: boolean;
}

export interface AudioFileInput {
  data: Uint8Array;
  filename: string;
  mimeType: string;
}

export interface TranscriptionRequest {
  file: AudioFileInput;
  model: string;
  language?: string;
  prompt?: string;
  response_format?: AudioResponseFormat;
  temperature?: number;
  timestamp_granularities?: TimestampGranularity[];
  diarize?: boolean;
  signal?: AbortSignal;
}

export interface TranslationRequest {
  file: AudioFileInput;
  model: string;
  targetLanguage?: string;
  prompt?: string;
  response_format?: AudioResponseFormat;
  temperature?: number;
  timestamp_granularities?: TimestampGranularity[];
  diarize?: boolean;
  signal?: AbortSignal;
}

export interface RawProviderTranscription {
  text?: string;
  language?: string;
  duration?: number;
  model?: string;
  task?: 'transcribe' | 'translate';
  words?: Array<Record<string, unknown>>;
  segments?: Array<Record<string, unknown>>;
  utterances?: Array<Record<string, unknown>>;
  timestampUnit?: 'seconds' | 'milliseconds';
}

export interface SttProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  transcribe(request: TranscriptionRequest): Promise<RawProviderTranscription>;
  translate?(request: TranslationRequest): Promise<RawProviderTranscription>;
}

export type TextTranslator = (params: {
  text: string;
  sourceLanguage: string | null;
  targetLanguage: string;
  signal?: AbortSignal;
}) => Promise<string>;
