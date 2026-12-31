import { isRecord, optionalNumber, optionalString } from '@/lib/json';
import { whisperLanguage } from '@/lib/transcription/language';
import type { SegmentTranscriber, SegmentTranscription } from '@/lib/transcription/provider';
import type { TranscriptSegment } from '@/lib/transcription/types';
import { BUILT_IN_TERMS, fixBuiltInTerms, normalizeVocabulary } from '@/lib/transcription/vocabulary';

export const SCRIBE_MODEL = 'scribe_v3';
export const SCRIBE_URL = 'https://api.elevenlabs.io/v1/speech-to-text';

/** Scribe runs about 60 times faster than real time, so this covers hours of audio. */
const TIMEOUT_MS = 4 * 60 * 1_000;
const DELETE_ATTEMPTS = 3;
const DELETE_RETRY_MS = 250;
/** For every attempt together: the transcript waits for this. */
const DELETE_BUDGET_MS = 10 * 1_000;
/** Past 100 key terms every request is billed as at least 20 seconds. */
const MAX_KEY_TERMS = 100;
/** Scribe's own limits on one key term. */
const MAX_KEY_TERM_LENGTH = 50;
const MAX_KEY_TERM_WORDS = 5;
/** A pause this long starts a new transcript line, as does the end of a sentence. */
const LINE_PAUSE_MS = 1_000;
/** Speech with no punctuation is still cut into lines of about Whisper's length. */
const MAX_LINE_MS = 30_000;
/** A full stop followed by a space that ends no sentence: "Dr. ", "U.S. ", "e.g. ". */
const ABBREVIATION = /(?:^|[^\p{L}])(?:mr|mrs|ms|dr|prof|st|vs|\p{L})\.\s+$/iu;

export type ScribeSender = (form: FormData) => Promise<unknown>;

/** Sends the form with the account's key. An error carries the status, never the reply, which can quote the audio. */
export function scribeSender(apiKey: string): ScribeSender {
  return async (form) => {
    const response = await fetch(SCRIBE_URL, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey },
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`ElevenLabs speech to text answered ${response.status}`);
    }
    const reply: unknown = await response.json();
    await deleteFromScribe(apiKey, isRecord(reply) ? optionalString(reply.transcription_id) : undefined);
    return reply;
  };
}

/**
 * ElevenLabs keeps the audio and its transcript until told otherwise, so each
 * is deleted as soon as the words are here. A failed delete is logged and
 * never costs the transcript. A call that fails before its reply can be read
 * gives no id, so nothing can be deleted; `tryTranscribe` logs those.
 */
async function deleteFromScribe(apiKey: string, transcriptionId: string | undefined): Promise<void> {
  let error = 'the reply named no transcript';
  const signal = AbortSignal.timeout(DELETE_BUDGET_MS);
  for (let attempt = 0; transcriptionId && attempt < DELETE_ATTEMPTS && !signal.aborted; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, DELETE_RETRY_MS * attempt));
    try {
      const response = await fetch(`${SCRIBE_URL}/transcripts/${encodeURIComponent(transcriptionId)}`, {
        method: 'DELETE',
        headers: { 'xi-api-key': apiKey },
        signal,
      });
      await response.body?.cancel();
      // 404: an earlier attempt got through and only its answer was lost.
      if (response.ok || response.status === 404) return;
      error = `answered ${response.status}`;
      if (response.status < 500 && response.status !== 429) break;
    } catch (cause) {
      error = cause instanceof Error ? cause.name : 'unknown';
    }
  }
  console.error(JSON.stringify({ message: 'ElevenLabs kept a transcript: delete failed', transcriptionId, error }));
}

/** The user's words Scribe accepts as key terms. */
export function scribeKeyTerms(vocabulary: readonly string[] = []): string[] {
  return normalizeVocabulary([...BUILT_IN_TERMS, ...vocabulary])
    .filter((term) => term.length <= MAX_KEY_TERM_LENGTH && term.split(' ').length <= MAX_KEY_TERM_WORDS && !/[<>{}[\]\\]/.test(term))
    .slice(0, MAX_KEY_TERMS);
}

export function scribeForm(opts: {
  audio: Uint8Array;
  language?: string;
  vocabulary?: readonly string[];
  speakers?: boolean;
}): FormData {
  const form = new FormData();
  form.append('model_id', SCRIBE_MODEL);
  form.append('file', new Blob([opts.audio as Uint8Array<ArrayBuffer>]), 'audio');
  const language = whisperLanguage(opts.language);
  if (language) form.append('language_code', language);
  form.append('timestamps_granularity', 'word');
  form.append('tag_audio_events', 'false');
  // Whisper leaves out "um" and false starts too, and the notes don't want them.
  form.append('no_verbatim', 'true');
  form.append('diarize', String(opts.speakers ?? false));
  for (const term of scribeKeyTerms(opts.vocabulary)) form.append('keyterms', term);
  return form;
}

/**
 * ElevenLabs Scribe v3 behind the same interface as Whisper. It has no use for
 * a meeting's context or a voice-activity filter, so those are ignored.
 */
export class ElevenLabsSegmentTranscriber implements SegmentTranscriber {
  constructor(private readonly send: ScribeSender) {}

  async transcribe(args: Parameters<SegmentTranscriber['transcribe']>[0]): Promise<SegmentTranscription> {
    return scribeTranscription(await this.send(scribeForm(args)), whisperLanguage(args.language));
  }
}

export function scribeTranscription(response: unknown, fallbackLanguage?: string): SegmentTranscription {
  if (!isRecord(response) || typeof response.text !== 'string') {
    throw new Error('ElevenLabs returned an invalid transcription response');
  }
  const text = fixBuiltInTerms(response.text.trim());
  const durationSec = optionalNumber(response.audio_duration_secs);
  const segments = scribeLines(Array.isArray(response.words) ? response.words : []);
  if (segments.length === 0 && text) {
    segments.push({ startMs: 0, endMs: Math.round((durationSec ?? 0) * 1_000), text, isFinal: true });
  }
  const languageProbability = optionalNumber(response.language_probability);
  return {
    text,
    segments,
    language: shortLanguage(optionalString(response.language_code)) ?? fallbackLanguage,
    ...(languageProbability !== undefined ? { languageProbability } : {}),
    durationSec,
  };
}

/**
 * Scribe returns timed words and the spacing between them, not lines. A line
 * ends with its sentence, at a pause, when the speaker changes, or when it has
 * run too long.
 */
function scribeLines(words: readonly unknown[]): TranscriptSegment[] {
  const lines: TranscriptSegment[] = [];
  let line: TranscriptSegment | null = null;
  let ended = false;
  const close = () => {
    const text = line && fixBuiltInTerms(line.text.trim());
    if (line && text) lines.push({ ...line, text });
    line = null;
    ended = false;
  };
  for (const word of words) {
    if (!isRecord(word) || typeof word.text !== 'string') continue;
    if (word.type === 'audio_event') continue;
    if (word.type === 'spacing') {
      if (line) line.text += word.text;
      // "3.5" and "example.com" carry on without a space; a sentence does not.
      ended = !!line && /[.!?…]["'”’)\]]*\s+$/.test(line.text) && !ABBREVIATION.test(line.text);
      continue;
    }
    const start = optionalNumber(word.start);
    const end = optionalNumber(word.end);
    const at: number = start === undefined ? (line?.endMs ?? lines.at(-1)?.endMs ?? 0) : Math.round(start * 1_000);
    const until = end === undefined ? at : Math.max(at, Math.round(end * 1_000));
    const speakerId = optionalString(word.speaker_id);
    if (line && (ended || /[。！？]$/.test(line.text) || at - line.endMs >= LINE_PAUSE_MS || speakerId !== line.speakerId || until - line.startMs > MAX_LINE_MS)) close();
    if (line) {
      line.text += word.text;
      line.endMs = Math.max(line.endMs, until);
    } else {
      line = { startMs: at, endMs: until, text: word.text, isFinal: true, ...(speakerId ? { speakerId } : {}) };
    }
  }
  close();
  return lines;
}

/** Scribe names languages with two or three letters ("en", "eng"); Eavesy stores Whisper's two. */
function shortLanguage(code: string | undefined): string | undefined {
  if (!code) return undefined;
  try {
    const short = Intl.getCanonicalLocales(code)[0]?.toLowerCase();
    if (short === 'fil') return 'tl';
    return short === 'cmn' ? 'zh' : short;
  } catch {
    return undefined;
  }
}

/** What `primary` heard, or null when it failed, so an outage at one vendor never costs a transcript. */
export async function tryTranscribe(
  primary: SegmentTranscriber,
  args: Parameters<SegmentTranscriber['transcribe']>[0],
): Promise<SegmentTranscription | null> {
  const started = Date.now();
  try {
    return await primary.transcribe(args);
  } catch (error) {
    console.warn(JSON.stringify({
      message: 'transcription fell back to Whisper',
      ms: Date.now() - started,
      error: error instanceof Error ? error.message : 'unknown',
    }));
    return null;
  }
}

/**
 * `primary`, with Whisper behind it. A pass without the voice-activity filter
 * goes straight to Whisper: it is asked for after hearing nothing, and Scribe
 * has no such filter, so it would charge again for the same answer.
 */
export function withFallback(primary: SegmentTranscriber, whisper: SegmentTranscriber): SegmentTranscriber {
  return {
    transcribe: async (args) =>
      (args.vadFilter === false ? null : await tryTranscribe(primary, args)) ?? whisper.transcribe(args),
  };
}
