import { lookupAudioDeprecation } from './deprecations.ts';
import {
  AudioRateLimiter,
  isRetryableStatus,
  parseRetryAfterMs,
  sanitizeSecretText,
  withRetry,
} from './resilience.ts';
import {
  AudioAdapterError,
  type FetchLike,
  type RealtimeAudioTransport,
  type RetryOptions,
  type SpeechFormat,
  type SpeechProviderResult,
  type SpeechRequest,
  type SpeechResponse,
  type TtsProvider,
} from './types.ts';

const CONTENT_TYPES: Record<SpeechFormat, string> = {
  mp3: 'audio/mpeg',
  opus: 'audio/opus',
  aac: 'audio/aac',
  flac: 'audio/flac',
  wav: 'audio/wav',
  pcm: 'audio/pcm',
};

const VALID_FORMATS = new Set<SpeechFormat>(['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm']);

export function contentTypeForSpeechFormat(format: SpeechFormat): string {
  return CONTENT_TYPES[format];
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes inside a standard RIFF/WAV header.
 */
export function encodePcm16ToWav(
  pcmChunks: Uint8Array[],
  sampleRateHz: number,
  channels = 1,
): Uint8Array {
  const totalPcmBytes = pcmChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const blockAlign = channels * 2;
  const byteRate = sampleRateHz * blockAlign;
  const buffer = new ArrayBuffer(44 + totalPcmBytes);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);

  const writeAscii = (offset: number, str: string): void => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + totalPcmBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM linear quantization
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, totalPcmBytes, true);

  let offset = 44;
  for (const chunk of pcmChunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export class MockTtsProvider implements TtsProvider {
  readonly name: string;
  calls = 0;
  private readonly handler:
    | ((req: Parameters<TtsProvider['synthesize']>[0], attempt: number) => Promise<SpeechProviderResult>)
    | undefined;

  constructor(
    options?: {
      name?: string;
      handler?: (req: Parameters<TtsProvider['synthesize']>[0], attempt: number) => Promise<SpeechProviderResult>;
    },
  ) {
    this.name = options?.name ?? 'mock-tts';
    this.handler = options?.handler;
  }

  async synthesize(req: Parameters<TtsProvider['synthesize']>[0]): Promise<SpeechProviderResult> {
    this.calls++;
    if (this.handler) {
      return this.handler(req, this.calls);
    }
    const payload = new TextEncoder().encode(`MOCK:${req.model}:${req.voice}:${req.response_format}:${req.input}`);
    return {
      audio: payload,
      contentType: contentTypeForSpeechFormat(req.response_format),
      format: req.response_format,
      model: `mock-${req.model}`,
      voice: req.voice,
      metadata: { mock: true },
    };
  }
}

export interface CompatibleHttpTtsProviderOptions {
  name?: string;
  baseUrl: string;
  apiKey?: string;
  endpointPath?: string;
  modelMap?: Record<string, string>;
  defaultModel?: string;
  voiceMap?: Record<string, string>;
  extraHeaders?: Record<string, string>;
  fetchImpl?: FetchLike;
}

/**
 * Calls any OpenAI-compatible HTTP `/v1/audio/speech` endpoint while remapping
 * retired OpenAI models (`tts-1`, `tts-1-hd`, `gpt-4o-mini-tts*`) and voices.
 */
export class CompatibleHttpTtsProvider implements TtsProvider {
  readonly name: string;
  private readonly endpointUrl: string;
  private readonly apiKey: string | undefined;
  private readonly modelMap: Record<string, string>;
  private readonly defaultModel: string | undefined;
  private readonly voiceMap: Record<string, string>;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: FetchLike;

  constructor(options: CompatibleHttpTtsProviderOptions) {
    this.name = options.name ?? 'compatible-http-tts';
    const base = options.baseUrl.replace(/\/+$/, '');
    const path = options.endpointPath ?? '/v1/audio/speech';
    this.endpointUrl = `${base}${path.startsWith('/') ? path : `/${path}`}`;
    this.apiKey = options.apiKey;
    this.modelMap = options.modelMap ?? {};
    this.defaultModel = options.defaultModel;
    this.voiceMap = options.voiceMap ?? {};
    this.extraHeaders = options.extraHeaders ?? {};
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async synthesize(req: Parameters<TtsProvider['synthesize']>[0]): Promise<SpeechProviderResult> {
    const mappedModel = this.modelMap[req.model] ?? this.defaultModel ?? req.model;
    const mappedVoice = this.voiceMap[req.voice] ?? req.voice;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.extraHeaders,
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const bodyObj: Record<string, unknown> = {
      model: mappedModel,
      input: req.input,
      voice: mappedVoice,
      response_format: req.response_format,
      speed: req.speed,
    };
    if (req.instructions) {
      bodyObj.instructions = req.instructions;
    }

    const response = await this.fetchImpl(this.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
      signal: req.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const safe = sanitizeSecretText(text, this.apiKey ? [this.apiKey] : []);
      throw new AudioAdapterError(
        `${this.name} TTS failed with HTTP ${response.status}${safe ? `: ${safe}` : ''}`,
        {
          code: `http_${response.status}`,
          provider: this.name,
          status: response.status,
          retryable: isRetryableStatus(response.status),
          retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
        },
      );
    }

    const audio = new Uint8Array(await response.arrayBuffer());
    return {
      audio,
      contentType: response.headers.get('content-type') ?? contentTypeForSpeechFormat(req.response_format),
      format: req.response_format,
      model: mappedModel,
      voice: mappedVoice,
    };
  }
}

export interface RealtimeBridgeTtsProviderOptions {
  name?: string;
  transport: RealtimeAudioTransport;
  realtimeModel?: string;
  voiceMap?: Record<string, string>;
}

/**
 * Bridges legacy HTTP `/v1/audio/speech` calls to a Realtime API transport
 * (e.g., `gpt-realtime-2.1-mini` WebSocket session). Outputs raw `pcm` or
 * properly framed RIFF/WAV bytes (`wav`).
 */
export class RealtimeBridgeTtsProvider implements TtsProvider {
  readonly name: string;
  private readonly transport: RealtimeAudioTransport;
  private readonly realtimeModel: string;
  private readonly voiceMap: Record<string, string>;

  constructor(options: RealtimeBridgeTtsProviderOptions) {
    this.name = options.name ?? 'realtime-tts-bridge';
    this.transport = options.transport;
    this.realtimeModel = options.realtimeModel ?? 'gpt-realtime-2.1-mini';
    this.voiceMap = options.voiceMap ?? {};
  }

  async synthesize(req: Parameters<TtsProvider['synthesize']>[0]): Promise<SpeechProviderResult> {
    if (req.response_format !== 'wav' && req.response_format !== 'pcm') {
      throw new AudioAdapterError(
        `RealtimeBridgeTtsProvider emits PCM16 or WAV only; requested "${req.response_format}". Pipe through an external transcoder (e.g., ffmpeg) for compressed formats.`,
        {
          code: 'unsupported_format',
          provider: this.name,
          retryable: false,
        },
      );
    }

    const mappedVoice = this.voiceMap[req.voice] ?? req.voice;
    const { pcmChunks, sampleRateHz, channels = 1 } = await this.transport.synthesizePcm16({
      model: this.realtimeModel,
      voice: mappedVoice,
      input: req.input,
      speed: req.speed,
      instructions: req.instructions,
      signal: req.signal,
    });

    if (req.response_format === 'pcm') {
      const total = pcmChunks.reduce((acc, c) => acc + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of pcmChunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return {
        audio: merged,
        contentType: contentTypeForSpeechFormat('pcm'),
        format: 'pcm',
        model: this.realtimeModel,
        voice: mappedVoice,
        metadata: { sampleRateHz, channels },
      };
    }

    return {
      audio: encodePcm16ToWav(pcmChunks, sampleRateHz, channels),
      contentType: contentTypeForSpeechFormat('wav'),
      format: 'wav',
      model: this.realtimeModel,
      voice: mappedVoice,
      metadata: { sampleRateHz, channels },
    };
  }
}

export interface SpeechRouterAdapterOptions {
  defaultProvider: TtsProvider;
  routes?: Record<string, TtsProvider>;
  fallbackProviders?: TtsProvider[];
  maxInputChars?: number;
  retry?: RetryOptions;
  rateLimiter?: AudioRateLimiter;
  now?: () => number;
  onDeprecationWarning?: (warning: string, model: string) => void;
}

/**
 * Drop-in compatibility router replacing direct `/v1/audio/speech` calls to
 * retired OpenAI TTS models (`tts-1`, `tts-1-hd`, `gpt-4o-mini-tts*`).
 */
export class SpeechRouterAdapter {
  private readonly defaultProvider: TtsProvider;
  private readonly routes: Map<string, TtsProvider>;
  private readonly fallbackProviders: TtsProvider[];
  private readonly maxInputChars: number;
  private readonly retry: RetryOptions;
  private readonly rateLimiter: AudioRateLimiter | undefined;
  private readonly now: () => number;
  private readonly onDeprecationWarning: SpeechRouterAdapterOptions['onDeprecationWarning'];

  constructor(options: SpeechRouterAdapterOptions) {
    this.defaultProvider = options.defaultProvider;
    this.routes = new Map(
      Object.entries(options.routes ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.fallbackProviders = options.fallbackProviders ?? [];
    this.maxInputChars = options.maxInputChars ?? 4096;
    this.retry = options.retry ?? {};
    this.rateLimiter = options.rateLimiter;
    this.now = options.now ?? Date.now;
    this.onDeprecationWarning = options.onDeprecationWarning;
  }

  async createSpeech(request: SpeechRequest): Promise<SpeechResponse> {
    const model = request.model.trim();
    const input = request.input;
    const voice = request.voice.trim();
    const format: SpeechFormat = request.response_format ?? 'mp3';
    const speed = request.speed ?? 1.0;

    if (!model) {
      throw new AudioAdapterError('Speech request requires a non-empty model.', {
        code: 'invalid_request',
        provider: 'router',
      });
    }
    if (!input || input.trim().length === 0) {
      throw new AudioAdapterError('Speech request requires non-empty input text.', {
        code: 'invalid_request',
        provider: 'router',
      });
    }
    if (input.length > this.maxInputChars) {
      throw new AudioAdapterError(
        `Speech input length (${input.length}) exceeds maxInputChars (${this.maxInputChars}).`,
        { code: 'input_too_long', provider: 'router' },
      );
    }
    if (!voice) {
      throw new AudioAdapterError('Speech request requires a non-empty voice.', {
        code: 'invalid_request',
        provider: 'router',
      });
    }
    if (!VALID_FORMATS.has(format)) {
      throw new AudioAdapterError(`Unsupported response_format "${format}".`, {
        code: 'invalid_format',
        provider: 'router',
      });
    }
    if (!Number.isFinite(speed) || speed < 0.25 || speed > 4.0) {
      throw new AudioAdapterError('Speech speed must be between 0.25 and 4.0.', {
        code: 'invalid_speed',
        provider: 'router',
      });
    }

    const warnings: string[] = [];
    const deprecation = lookupAudioDeprecation(model);
    if (deprecation && deprecation.category === 'tts') {
      const msg = `Model "${model}" shuts down on ${deprecation.shutdownDate} (${deprecation.affectedEndpoints.join(', ')}). Routing via compatibility adapter.`;
      warnings.push(msg);
      this.onDeprecationWarning?.(msg, model);
    }

    const primary = this.routes.get(model.toLowerCase()) ?? this.defaultProvider;
    const chain: TtsProvider[] = [primary];
    for (const fb of this.fallbackProviders) {
      if (fb !== primary && !chain.includes(fb)) chain.push(fb);
    }

    const start = this.now();
    let lastError: unknown;

    for (let i = 0; i < chain.length; i++) {
      const provider = chain[i]!;
      const execute = async (): Promise<SpeechProviderResult> =>
        withRetry(
          (signal) =>
            provider.synthesize({
              model,
              input,
              voice,
              response_format: format,
              speed,
              instructions: request.instructions,
              signal,
            }),
          { ...this.retry, provider: provider.name, signal: request.signal },
        );

      try {
        const result = this.rateLimiter
          ? await this.rateLimiter.run(execute, request.signal)
          : await execute();

        return {
          audio: result.audio,
          contentType: result.contentType,
          format: result.format,
          provider: provider.name,
          model: result.model,
          originalModel: model,
          voice: result.voice,
          latencyMs: Math.max(0, this.now() - start),
          fallbackUsed: i > 0,
          warnings,
          metadata: result.metadata,
        };
      } catch (err) {
        lastError = err;
        warnings.push(
          `Provider "${provider.name}" failed (${err instanceof Error ? err.message : 'unknown error'}).`,
        );
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new AudioAdapterError('All configured TTS providers failed.', {
          code: 'all_providers_failed',
          provider: 'router',
        });
  }
}
