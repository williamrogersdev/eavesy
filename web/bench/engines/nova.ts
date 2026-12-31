import { SPEAKER_MODEL as NOVA_MODEL } from '@/lib/ai/workers-ai';
import { isRecord } from '@/lib/json';
import type { SegmentTranscriber } from '@/lib/transcription/provider';

/** Posts the audio to a model path: over REST, Workers AI takes Nova-3's options as the query and the file as the body. */
export type NovaSender = (path: string, audio: Uint8Array) => Promise<unknown>;

/** Nova-3's words from its reply. Throws on a reply without a transcript, so a changed shape is not scored as silence. */
export function novaText(result: unknown): string {
  const results = isRecord(result) && isRecord(result.results) ? result.results : null;
  const channel: unknown = results && Array.isArray(results.channels) ? results.channels[0] : null;
  const alternative: unknown = isRecord(channel) && Array.isArray(channel.alternatives) ? channel.alternatives[0] : null;
  if (!isRecord(alternative) || typeof alternative.transcript !== 'string') throw new Error('nova: reply without a transcript');
  return alternative.transcript.trim();
}

/** Nova-3 behind the interface Whisper uses. It is not sent the vocabulary. */
export function novaTranscriber(send: NovaSender): SegmentTranscriber {
  return {
    async transcribe({ audio, language }) {
      const query = new URLSearchParams({ smart_format: 'true', ...(language ? { language } : { detect_language: 'true' }) });
      const text = novaText(await send(`${NOVA_MODEL}?${query}`, audio));
      return { text, segments: text ? [{ startMs: 0, endMs: 0, text, isFinal: true }] : [], language };
    },
  };
}
