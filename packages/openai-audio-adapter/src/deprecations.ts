import type { AudioDeprecationEntry, AudioDeprecationFinding } from './types.ts';

/**
 * Verified Q1 2027 OpenAI Audio API deprecation registry.
 * Source: https://developers.openai.com/api/docs/deprecations
 */
export const OPENAI_AUDIO_DEPRECATIONS: readonly AudioDeprecationEntry[] = [
  {
    id: 'tts-1',
    kind: 'model',
    category: 'tts',
    shutdownDate: '2027-01-06',
    affectedEndpoints: ['/v1/audio/speech'],
    replacementSummary: 'gpt-realtime-2.1-mini (Realtime API) or compatible TTS provider via SpeechRouterAdapter',
    breakingNotes: 'Requires architectural move off /v1/audio/speech; not a drop-in model rename.',
  },
  {
    id: 'tts-1-hd',
    kind: 'model',
    category: 'tts',
    shutdownDate: '2027-01-06',
    affectedEndpoints: ['/v1/audio/speech'],
    replacementSummary: 'gpt-realtime-2.1-mini (Realtime API) or compatible TTS provider via SpeechRouterAdapter',
    breakingNotes: 'Requires architectural move off /v1/audio/speech; not a drop-in model rename.',
  },
  {
    id: 'gpt-4o-mini-tts-2025-12-15',
    kind: 'model',
    category: 'tts',
    shutdownDate: '2027-01-06',
    affectedEndpoints: ['/v1/audio/speech'],
    replacementSummary: 'gpt-realtime-2.1-mini (Realtime API) or compatible TTS provider via SpeechRouterAdapter',
    breakingNotes: 'Snapshot retired with legacy /v1/audio/speech TTS family.',
  },
  {
    id: 'gpt-4o-mini-tts-2025-03-20',
    kind: 'model',
    category: 'tts',
    shutdownDate: '2027-01-06',
    affectedEndpoints: ['/v1/audio/speech'],
    replacementSummary: 'gpt-realtime-2.1-mini (Realtime API) or compatible TTS provider via SpeechRouterAdapter',
    breakingNotes: 'Snapshot retired with legacy /v1/audio/speech TTS family.',
  },
  {
    id: 'gpt-4o-mini-tts',
    kind: 'model',
    category: 'tts',
    shutdownDate: '2027-01-06',
    affectedEndpoints: ['/v1/audio/speech'],
    replacementSummary: 'gpt-realtime-2.1-mini (Realtime API) or compatible TTS provider via SpeechRouterAdapter',
    breakingNotes: 'Requires architectural move off /v1/audio/speech; not a drop-in model rename.',
  },
  {
    id: 'gpt-4o-transcribe-diarize',
    kind: 'model',
    category: 'stt',
    shutdownDate: '2027-02-26',
    affectedEndpoints: ['/v1/audio/transcriptions'],
    replacementSummary: 'gpt-transcribe / gpt-live-transcribe or diarization-capable STT provider',
    breakingNotes: 'Verify speaker diarization parity; plain gpt-transcribe responses omit speaker splits.',
  },
  {
    id: 'gpt-4o-mini-transcribe',
    kind: 'model',
    category: 'stt',
    shutdownDate: '2027-02-26',
    affectedEndpoints: ['/v1/audio/transcriptions'],
    replacementSummary: 'gpt-transcribe (batch) or gpt-live-transcribe (streaming)',
    breakingNotes: 'Check timestamp and subtitle formatting support before switching.',
  },
  {
    id: 'gpt-4o-transcribe',
    kind: 'model',
    category: 'stt',
    shutdownDate: '2027-02-26',
    affectedEndpoints: ['/v1/audio/transcriptions'],
    replacementSummary: 'gpt-transcribe (batch) or gpt-live-transcribe (streaming)',
    breakingNotes: 'Check timestamp and subtitle formatting support before switching.',
  },
  {
    id: 'whisper-1',
    kind: 'model',
    category: 'stt',
    shutdownDate: '2027-02-26',
    affectedEndpoints: ['/v1/audio/transcriptions', '/v1/audio/translations'],
    replacementSummary: 'gpt-transcribe / gpt-live-transcribe + word-timestamp/translation adapter',
    breakingNotes: 'Legacy verbose_json word timestamps, SRT/VTT formats, and direct English translation need explicit parity handling.',
  },
  {
    id: '/v1/audio/translations',
    kind: 'endpoint',
    category: 'translation',
    shutdownDate: '2027-02-26',
    affectedEndpoints: ['/v1/audio/translations'],
    replacementSummary: 'Realtime translation session or transcribe -> text translation pipeline',
    breakingNotes: 'Legacy static audio translation endpoint shuts down 2027-02-26.',
  },
];

const ENTRY_BY_ID = new Map(OPENAI_AUDIO_DEPRECATIONS.map((entry) => [entry.id.toLowerCase(), entry]));

export function lookupAudioDeprecation(modelOrEndpoint: string): AudioDeprecationEntry | null {
  const normalized = modelOrEndpoint.trim().toLowerCase();
  const exact = ENTRY_BY_ID.get(normalized);
  if (exact) return exact;

  // Match versioned snapshots like gpt-4o-mini-tts-2025-xx-xx or gpt-4o-transcribe-YYYY-MM-DD.
  for (const entry of OPENAI_AUDIO_DEPRECATIONS) {
    if (entry.kind === 'model' && normalized.startsWith(`${entry.id}-`)) {
      return entry;
    }
    if (entry.kind === 'endpoint' && normalized.endsWith(entry.id)) {
      return entry;
    }
  }
  return null;
}

export function daysUntilShutdown(
  entry: AudioDeprecationEntry,
  now: Date = new Date(),
): { daysRemaining: number; urgency: 'past_due' | 'critical' | 'urgent' | 'upcoming' } {
  const shutdownMs = Date.parse(`${entry.shutdownDate}T00:00:00Z`);
  const deltaDays = Math.ceil((shutdownMs - now.getTime()) / 86_400_000);
  if (deltaDays < 0) return { daysRemaining: deltaDays, urgency: 'past_due' };
  if (deltaDays <= 14) return { daysRemaining: deltaDays, urgency: 'critical' };
  if (deltaDays <= 45) return { daysRemaining: deltaDays, urgency: 'urgent' };
  return { daysRemaining: deltaDays, urgency: 'upcoming' };
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Match longest identifiers first so `tts-1-hd` doesn't double-report `tts-1`.
const SORTED_SCAN_PATTERNS: Array<{ entry: AudioDeprecationEntry; regex: RegExp }> = [
  ...OPENAI_AUDIO_DEPRECATIONS,
]
  .sort((a, b) => b.id.length - a.id.length)
  .map((entry) => ({
    entry,
    regex:
      entry.kind === 'endpoint'
        ? new RegExp(`${escapeRegExp(entry.id)}`, 'gi')
        : new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(entry.id)}(?![A-Za-z0-9_-])`, 'g'),
  }));

export function scanSourceForAudioDeprecations(
  source: string,
  file = 'inline',
): AudioDeprecationFinding[] {
  const findings: AudioDeprecationFinding[] = [];
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? '';
    const claimedRanges: Array<[number, number]> = [];

    for (const { entry, regex } of SORTED_SCAN_PATTERNS) {
      regex.lastIndex = 0;
      for (const match of lineText.matchAll(regex)) {
        const start = match.index ?? 0;
        const end = start + match[0].length;
        const overlaps = claimedRanges.some(([s, e]) => start < e && end > s);
        if (overlaps) continue;
        claimedRanges.push([start, end]);

        findings.push({
          file,
          line: i + 1,
          column: start + 1,
          match: match[0],
          entry,
          snippet: lineText.trim().slice(0, 160),
        });
      }
    }
  }

  return findings;
}
