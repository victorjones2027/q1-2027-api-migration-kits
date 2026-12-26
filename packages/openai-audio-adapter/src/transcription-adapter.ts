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
  type NormalizedSegment,
  type NormalizedTranscription,
  type NormalizedWord,
  type ProviderCapabilities,
  type RawProviderTranscription,
  type RetryOptions,
  type SttProvider,
  type TextTranslator,
  type TimestampGranularity,
  type TranscriptionRequest,
  type TranslationRequest,
} from './types.ts';

function toNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function toUnitSeconds(value: number, unit: 'seconds' | 'milliseconds'): number {
  return unit === 'milliseconds' ? Number((value / 1000).toFixed(3)) : Number(value.toFixed(3));
}

function normalizeWords(
  rawWords: Array<Record<string, unknown>> | undefined,
  unit: 'seconds' | 'milliseconds',
): NormalizedWord[] {
  if (!Array.isArray(rawWords)) return [];
  const out: NormalizedWord[] = [];
  for (const w of rawWords) {
    const wordText =
      typeof w.word === 'string'
        ? w.word
        : typeof w.text === 'string'
          ? w.text
          : null;
    const startRaw = toNumber(w.start);
    const endRaw = toNumber(w.end);
    if (!wordText || startRaw === null || endRaw === null) continue;
    const item: NormalizedWord = {
      word: wordText,
      start: toUnitSeconds(startRaw, unit),
      end: toUnitSeconds(Math.max(startRaw, endRaw), unit),
    };
    if (typeof w.speaker === 'string' && w.speaker.length > 0) item.speaker = w.speaker;
    const conf = toNumber(w.confidence ?? w.probability);
    if (conf !== null) item.confidence = conf;
    out.push(item);
  }
  return out;
}

function normalizeSegments(
  raw: RawProviderTranscription,
  unit: 'seconds' | 'milliseconds',
): NormalizedSegment[] {
  const source = Array.isArray(raw.segments)
    ? raw.segments
    : Array.isArray(raw.utterances)
      ? raw.utterances
      : [];

  const out: NormalizedSegment[] = [];
  for (let i = 0; i < source.length; i++) {
    const s = source[i]!;
    const startRaw = toNumber(s.start);
    const endRaw = toNumber(s.end);
    const text = typeof s.text === 'string' ? s.text.trim() : '';
    if (startRaw === null || endRaw === null || text.length === 0) continue;

    const seg: NormalizedSegment = {
      id: typeof s.id === 'number' && Number.isFinite(s.id) ? s.id : i,
      start: toUnitSeconds(startRaw, unit),
      end: toUnitSeconds(Math.max(startRaw, endRaw), unit),
      text,
    };
    if (typeof s.speaker === 'string' && s.speaker.length > 0) seg.speaker = s.speaker;
    if (Array.isArray(s.words)) {
      const segWords = normalizeWords(s.words as Array<Record<string, unknown>>, unit);
      if (segWords.length > 0) seg.words = segWords;
    }
    const avgLogprob = toNumber(s.avg_logprob);
    if (avgLogprob !== null) seg.avgLogprob = avgLogprob;
    const noSpeechProb = toNumber(s.no_speech_prob);
    if (noSpeechProb !== null) seg.noSpeechProb = noSpeechProb;
    out.push(seg);
  }
  return out;
}

export function normalizeRawTranscription(
  raw: RawProviderTranscription,
  meta: {
    task: 'transcribe' | 'translate';
    provider: string;
    originalModel: string;
    targetLanguage: string | null;
    requestedGranularities: TimestampGranularity[];
    requestedDiarization: boolean;
    capabilities: ProviderCapabilities;
    latencyMs: number;
    fallbackUsed: boolean;
    initialWarnings?: string[];
  },
): NormalizedTranscription {
  const unit = raw.timestampUnit ?? 'seconds';
  const segments = normalizeSegments(raw, unit);
  let words = normalizeWords(raw.words, unit);

  // Flatten segment-embedded words when top-level words are omitted.
  if (words.length === 0 && segments.some((s) => s.words && s.words.length > 0)) {
    words = segments.flatMap((s) =>
      (s.words ?? []).map((w) => ({
        ...w,
        speaker: w.speaker ?? s.speaker,
      })),
    );
  }

  const speakersSet = new Set<string>();
  for (const s of segments) if (s.speaker) speakersSet.add(s.speaker);
  for (const w of words) if (w.speaker) speakersSet.add(w.speaker);

  const text =
    typeof raw.text === 'string' && raw.text.length > 0
      ? raw.text.trim()
      : segments.map((s) => s.text).join(' ').trim();

  let duration = toNumber(raw.duration);
  if (duration !== null) {
    duration = toUnitSeconds(duration, unit);
  } else if (segments.length > 0) {
    duration = segments[segments.length - 1]!.end;
  } else if (words.length > 0) {
    duration = words[words.length - 1]!.end;
  }

  const warnings = [...(meta.initialWarnings ?? [])];
  if (meta.requestedGranularities.includes('word') && words.length === 0) {
    warnings.push(
      `Provider "${meta.provider}" did not return word-level timestamps; callers expecting Whisper verbose_json words[] must handle an empty array or route to a timestamp-capable provider.`,
    );
  }
  if (meta.requestedGranularities.includes('segment') && segments.length === 0) {
    warnings.push(
      `Provider "${meta.provider}" did not return segment timestamps; subtitle (SRT/VTT) output will degrade to a single un-timed cue unless segmented upstream.`,
    );
  }
  if (meta.requestedDiarization && speakersSet.size === 0) {
    warnings.push(
      `Provider "${meta.provider}" did not return speaker diarization labels; speakers[] is empty.`,
    );
  }

  const actualGranularities: TimestampGranularity[] = [];
  if (words.length > 0) actualGranularities.push('word');
  if (segments.length > 0) actualGranularities.push('segment');

  return {
    task: meta.task,
    text,
    language: typeof raw.language === 'string' && raw.language.length > 0 ? raw.language : null,
    targetLanguage: meta.targetLanguage,
    duration,
    provider: meta.provider,
    model: raw.model ?? meta.originalModel,
    originalModel: meta.originalModel,
    timestampGranularities: actualGranularities,
    words,
    segments,
    speakers: [...speakersSet],
    capabilities: meta.capabilities,
    warnings,
    latencyMs: meta.latencyMs,
    fallbackUsed: meta.fallbackUsed,
  };
}

function formatCueTime(seconds: number, decimalSep: ',' | '.'): string {
  const clamped = Math.max(0, seconds);
  const totalMs = Math.round(clamped * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}${decimalSep}${String(ms).padStart(3, '0')}`;
}

export function toOpenAIVerboseJson(result: NormalizedTranscription): Record<string, unknown> {
  return {
    task: result.task,
    language: result.language ?? 'unknown',
    duration: result.duration ?? 0,
    text: result.text,
    words: result.words.map((w) => ({
      word: w.word,
      start: w.start,
      end: w.end,
      ...(w.speaker ? { speaker: w.speaker } : {}),
    })),
    segments: result.segments.map((s) => ({
      id: s.id,
      start: s.start,
      end: s.end,
      text: s.text,
      ...(s.speaker ? { speaker: s.speaker } : {}),
      ...(s.avgLogprob !== undefined ? { avg_logprob: s.avgLogprob } : {}),
      ...(s.noSpeechProb !== undefined ? { no_speech_prob: s.noSpeechProb } : {}),
    })),
  };
}

export function toSrt(result: NormalizedTranscription): string {
  const cues =
    result.segments.length > 0
      ? result.segments
      : result.text
        ? [{ id: 0, start: 0, end: result.duration ?? 1, text: result.text }]
        : [];

  return cues
    .map((cue, idx) => {
      const label = cue.speaker ? `[${cue.speaker}] ${cue.text}` : cue.text;
      return `${idx + 1}\n${formatCueTime(cue.start, ',')} --> ${formatCueTime(cue.end, ',')}\n${label}`;
    })
    .join('\n\n')
    .concat(cues.length > 0 ? '\n' : '');
}

export function toVtt(result: NormalizedTranscription): string {
  const cues =
    result.segments.length > 0
      ? result.segments
      : result.text
        ? [{ id: 0, start: 0, end: result.duration ?? 1, text: result.text }]
        : [];

  const body = cues
    .map((cue) => {
      const label = cue.speaker ? `<v ${cue.speaker}>${cue.text}` : cue.text;
      return `${formatCueTime(cue.start, '.')} --> ${formatCueTime(cue.end, '.')}\n${label}`;
    })
    .join('\n\n');

  return cues.length > 0 ? `WEBVTT\n\n${body}\n` : 'WEBVTT\n';
}

export class MockSttProvider implements SttProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  private readonly transcribeFn: SttProvider['transcribe'];
  readonly translate: SttProvider['translate'];

  constructor(options?: {
    name?: string;
    capabilities?: Partial<ProviderCapabilities>;
    transcribeFn?: SttProvider['transcribe'];
    translateFn?: SttProvider['translate'];
  }) {
    this.name = options?.name ?? 'mock-stt';
    this.capabilities = {
      wordTimestamps: options?.capabilities?.wordTimestamps ?? true,
      segments: options?.capabilities?.segments ?? true,
      diarization: options?.capabilities?.diarization ?? true,
      nativeTranslation: options?.capabilities?.nativeTranslation ?? false,
    };
    this.transcribeFn =
      options?.transcribeFn ??
      (async () => ({
        text: 'Hello world from mock transcription.',
        language: 'en',
        duration: 2.4,
        model: 'mock-stt-v1',
        words: [
          { word: 'Hello', start: 0.0, end: 0.4, speaker: 'speaker_0' },
          { word: 'world', start: 0.45, end: 0.9, speaker: 'speaker_0' },
        ],
        segments: [
          { id: 0, start: 0.0, end: 1.2, text: 'Hello world', speaker: 'speaker_0' },
          { id: 1, start: 1.25, end: 2.4, text: 'from mock transcription.', speaker: 'speaker_1' },
        ],
      }));
    this.translate = options?.translateFn;
  }

  transcribe(request: TranscriptionRequest): Promise<RawProviderTranscription> {
    return this.transcribeFn(request);
  }
}

export interface CompatibleHttpSttProviderOptions {
  name?: string;
  baseUrl: string;
  apiKey?: string;
  transcribePath?: string;
  translatePath?: string;
  modelMap?: Record<string, string>;
  defaultModel?: string;
  capabilities?: Partial<ProviderCapabilities>;
  extraHeaders?: Record<string, string>;
  fetchImpl?: FetchLike;
}

export class CompatibleHttpSttProvider implements SttProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly transcribePath: string;
  private readonly translatePath: string;
  private readonly modelMap: Record<string, string>;
  private readonly defaultModel: string | undefined;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: FetchLike;

  constructor(options: CompatibleHttpSttProviderOptions) {
    this.name = options.name ?? 'compatible-http-stt';
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.transcribePath = options.transcribePath ?? '/v1/audio/transcriptions';
    this.translatePath = options.translatePath ?? '/v1/audio/translations';
    this.modelMap = options.modelMap ?? {};
    this.defaultModel = options.defaultModel;
    this.capabilities = {
      wordTimestamps: options.capabilities?.wordTimestamps ?? true,
      segments: options.capabilities?.segments ?? true,
      diarization: options.capabilities?.diarization ?? false,
      nativeTranslation: options.capabilities?.nativeTranslation ?? false,
    };
    this.extraHeaders = options.extraHeaders ?? {};
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async transcribe(request: TranscriptionRequest): Promise<RawProviderTranscription> {
    return this.postMultipart(this.transcribePath, {
      file: request.file,
      model: this.modelMap[request.model] ?? this.defaultModel ?? request.model,
      language: request.language,
      prompt: request.prompt,
      response_format: request.response_format ?? 'verbose_json',
      temperature: request.temperature,
      timestamp_granularities: request.timestamp_granularities,
      signal: request.signal,
    });
  }

  async translate(request: TranslationRequest): Promise<RawProviderTranscription> {
    if (!this.capabilities.nativeTranslation) {
      throw new AudioAdapterError(
        `${this.name} does not advertise native /v1/audio/translations support.`,
        { code: 'translation_not_supported', provider: this.name, retryable: false },
      );
    }
    return this.postMultipart(this.translatePath, {
      file: request.file,
      model: this.modelMap[request.model] ?? this.defaultModel ?? request.model,
      prompt: request.prompt,
      response_format: request.response_format ?? 'verbose_json',
      temperature: request.temperature,
      signal: request.signal,
    });
  }

  private async postMultipart(
    path: string,
    params: {
      file: TranscriptionRequest['file'];
      model: string;
      language?: string;
      prompt?: string;
      response_format: string;
      temperature?: number;
      timestamp_granularities?: TimestampGranularity[];
      signal?: AbortSignal;
    },
  ): Promise<RawProviderTranscription> {
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(params.file.data)], { type: params.file.mimeType }),
      params.file.filename,
    );
    form.append('model', params.model);
    form.append('response_format', params.response_format);
    if (params.language) form.append('language', params.language);
    if (params.prompt) form.append('prompt', params.prompt);
    if (params.temperature !== undefined) form.append('temperature', String(params.temperature));
    if (params.timestamp_granularities) {
      for (const g of params.timestamp_granularities) {
        form.append('timestamp_granularities[]', g);
      }
    }

    const headers: Record<string, string> = { ...this.extraHeaders };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const response = await this.fetchImpl(`${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`, {
      method: 'POST',
      headers,
      body: form,
      signal: params.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const safe = sanitizeSecretText(errText, this.apiKey ? [this.apiKey] : []);
      throw new AudioAdapterError(
        `${this.name} STT failed with HTTP ${response.status}${safe ? `: ${safe}` : ''}`,
        {
          code: `http_${response.status}`,
          provider: this.name,
          status: response.status,
          retryable: isRetryableStatus(response.status),
          retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
        },
      );
    }

    const rawText = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      const parsed = JSON.parse(rawText) as RawProviderTranscription;
      return { ...parsed, model: parsed.model ?? params.model };
    }
    return { text: rawText.trim(), model: params.model };
  }
}

export interface TranscriptionRouterAdapterOptions {
  defaultProvider: SttProvider;
  routes?: Record<string, SttProvider>;
  fallbackProviders?: SttProvider[];
  textTranslator?: TextTranslator;
  retry?: RetryOptions;
  rateLimiter?: AudioRateLimiter;
  now?: () => number;
  onDeprecationWarning?: (warning: string, id: string) => void;
}

/**
 * Drop-in compatibility layer for legacy `whisper-1`, `gpt-4o-transcribe*`,
 * and `/v1/audio/translations` shutdowns (2027-02-26).
 */
export class TranscriptionRouterAdapter {
  private readonly defaultProvider: SttProvider;
  private readonly routes: Map<string, SttProvider>;
  private readonly fallbackProviders: SttProvider[];
  private readonly textTranslator: TextTranslator | undefined;
  private readonly retry: RetryOptions;
  private readonly rateLimiter: AudioRateLimiter | undefined;
  private readonly now: () => number;
  private readonly onDeprecationWarning: TranscriptionRouterAdapterOptions['onDeprecationWarning'];

  constructor(options: TranscriptionRouterAdapterOptions) {
    this.defaultProvider = options.defaultProvider;
    this.routes = new Map(
      Object.entries(options.routes ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.fallbackProviders = options.fallbackProviders ?? [];
    this.textTranslator = options.textTranslator;
    this.retry = options.retry ?? {};
    this.rateLimiter = options.rateLimiter;
    this.now = options.now ?? Date.now;
    this.onDeprecationWarning = options.onDeprecationWarning;
  }

  async createTranscription(request: TranscriptionRequest): Promise<NormalizedTranscription> {
    if (!request.file.data || request.file.data.byteLength === 0) {
      throw new AudioAdapterError('Transcription request requires non-empty audio file bytes.', {
        code: 'invalid_audio',
        provider: 'router',
      });
    }

    const warnings: string[] = [];
    const dep = lookupAudioDeprecation(request.model);
    if (dep && dep.category === 'stt') {
      const msg = `Model "${request.model}" shuts down on ${dep.shutdownDate} (${dep.affectedEndpoints.join(', ')}).`;
      warnings.push(msg);
      this.onDeprecationWarning?.(msg, request.model);
    }

    const chain = this.buildProviderChain(request.model);
    const start = this.now();
    let lastError: unknown;

    for (let i = 0; i < chain.length; i++) {
      const provider = chain[i]!;
      const runCall = () =>
        withRetry(
          (signal) => provider.transcribe({ ...request, signal }),
          { ...this.retry, provider: provider.name, signal: request.signal },
        );

      try {
        const raw = this.rateLimiter
          ? await this.rateLimiter.run(runCall, request.signal)
          : await runCall();

        return normalizeRawTranscription(raw, {
          task: 'transcribe',
          provider: provider.name,
          originalModel: request.model,
          targetLanguage: null,
          requestedGranularities: request.timestamp_granularities ?? [],
          requestedDiarization: request.diarize ?? request.response_format === 'diarized_json',
          capabilities: provider.capabilities,
          latencyMs: Math.max(0, this.now() - start),
          fallbackUsed: i > 0,
          initialWarnings: warnings,
        });
      } catch (err) {
        lastError = err;
        warnings.push(
          `Provider "${provider.name}" failed (${err instanceof Error ? err.message : 'unknown error'}).`,
        );
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new AudioAdapterError('All configured STT providers failed.', {
          code: 'all_providers_failed',
          provider: 'router',
        });
  }

  async createTranslation(request: TranslationRequest): Promise<NormalizedTranscription> {
    const targetLanguage = (request.targetLanguage ?? 'en').trim().toLowerCase();
    const warnings: string[] = [];

    const epDep = lookupAudioDeprecation('/v1/audio/translations');
    if (epDep) {
      const msg = `Endpoint "/v1/audio/translations" shuts down on ${epDep.shutdownDate}. Routing via translation compatibility adapter.`;
      warnings.push(msg);
      this.onDeprecationWarning?.(msg, '/v1/audio/translations');
    }

    const chain = this.buildProviderChain(request.model);
    const start = this.now();
    let lastError: unknown;

    for (let i = 0; i < chain.length; i++) {
      const provider = chain[i]!;
      try {
        if (provider.capabilities.nativeTranslation && provider.translate) {
          const runCall = () =>
            withRetry(
              (signal) => provider.translate!({ ...request, targetLanguage, signal }),
              { ...this.retry, provider: provider.name, signal: request.signal },
            );
          const raw = this.rateLimiter
            ? await this.rateLimiter.run(runCall, request.signal)
            : await runCall();

          return normalizeRawTranscription(raw, {
            task: 'translate',
            provider: provider.name,
            originalModel: request.model,
            targetLanguage,
            requestedGranularities: request.timestamp_granularities ?? [],
            requestedDiarization: request.diarize ?? false,
            capabilities: provider.capabilities,
            latencyMs: Math.max(0, this.now() - start),
            fallbackUsed: i > 0,
            initialWarnings: warnings,
          });
        }

        // Fallback path: transcribe first, then translate text/segments via pluggable translator.
        const runTranscribe = () =>
          withRetry(
            (signal) => provider.transcribe({ ...request, signal }),
            { ...this.retry, provider: provider.name, signal: request.signal },
          );
        const raw = this.rateLimiter
          ? await this.rateLimiter.run(runTranscribe, request.signal)
          : await runTranscribe();

        const normalized = normalizeRawTranscription(raw, {
          task: 'translate',
          provider: provider.name,
          originalModel: request.model,
          targetLanguage,
          requestedGranularities: request.timestamp_granularities ?? [],
          requestedDiarization: request.diarize ?? false,
          capabilities: provider.capabilities,
          latencyMs: Math.max(0, this.now() - start),
          fallbackUsed: i > 0,
          initialWarnings: warnings,
        });

        if (!this.textTranslator) {
          normalized.warnings.push(
            `Provider "${provider.name}" lacks native translation and no textTranslator was supplied; returning original-language transcript.`,
          );
          return normalized;
        }

        // Preserve segment timing & speaker labels by translating each segment cleanly.
        if (normalized.segments.length > 0) {
          const translatedSegments: NormalizedSegment[] = [];
          for (const seg of normalized.segments) {
            const translated = await this.textTranslator({
              text: seg.text,
              sourceLanguage: normalized.language,
              targetLanguage,
              signal: request.signal,
            });
            translatedSegments.push({ ...seg, text: translated.trim() });
          }
          normalized.segments = translatedSegments;
          normalized.text = translatedSegments.map((s) => s.text).join(' ').trim();
        } else if (normalized.text) {
          normalized.text = (
            await this.textTranslator({
              text: normalized.text,
              sourceLanguage: normalized.language,
              targetLanguage,
              signal: request.signal,
            })
          ).trim();
        }
        normalized.warnings.push(
          `Synthesized translation via transcribe + textTranslator pipeline (${normalized.language ?? 'auto'} -> ${targetLanguage}).`,
        );
        normalized.latencyMs = Math.max(0, this.now() - start);
        return normalized;
      } catch (err) {
        lastError = err;
        warnings.push(
          `Provider "${provider.name}" failed (${err instanceof Error ? err.message : 'unknown error'}).`,
        );
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new AudioAdapterError('All configured STT/translation providers failed.', {
          code: 'all_providers_failed',
          provider: 'router',
        });
  }

  private buildProviderChain(model: string): SttProvider[] {
    const primary = this.routes.get(model.toLowerCase()) ?? this.defaultProvider;
    const chain: SttProvider[] = [primary];
    for (const fb of this.fallbackProviders) {
      if (fb !== primary && !chain.includes(fb)) chain.push(fb);
    }
    return chain;
  }
}
