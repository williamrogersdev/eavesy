import { isRecord } from '@/lib/json';

/** A stretch of audio one voice spoke, as the speaker model heard it. */
export interface SpokenWord {
  startMs: number;
  endMs: number;
  /** The model's own number for the voice, from 0, stable within one audio file. */
  speaker: number;
}

/** The words with a speaker from a Deepgram-shaped reply (`results.channels[0].alternatives[0].words`). */
export function spokenWords(result: unknown): SpokenWord[] {
  const results = isRecord(result) && isRecord(result.results) ? result.results : null;
  const channel = results && Array.isArray(results.channels) ? (results.channels as unknown[])[0] : null;
  const alternative = isRecord(channel) && Array.isArray(channel.alternatives) ? (channel.alternatives as unknown[])[0] : null;
  const words = isRecord(alternative) && Array.isArray(alternative.words) ? (alternative.words as unknown[]) : [];
  const out: SpokenWord[] = [];
  for (const word of words) {
    if (!isRecord(word)) continue;
    const { start, end, speaker } = word;
    if (typeof start !== 'number' || typeof end !== 'number' || typeof speaker !== 'number') continue;
    if (!Number.isInteger(speaker) || speaker < 0 || end < start) continue;
    out.push({ startMs: Math.round(start * 1_000), endMs: Math.round(end * 1_000), speaker });
  }
  return out;
}

/**
 * Which speaker said each transcript line: the voice that talks for most of
 * the line's time, or the nearest voice when none overlaps it. Speakers are
 * numbered in time order of the first line each one fills most of (`speaker_0`, `speaker_1`, ...), the
 * ids a notetaker bot's transcript already uses. Empty when fewer than two
 * voices were heard: one voice is a voice note and stays unlabelled.
 */
export function assignSpeakers(
  lines: readonly { id: string; startMs: number; endMs: number }[],
  words: readonly SpokenWord[],
): Map<string, string> {
  const assigned = new Map<string, string>();
  if (new Set(words.map((word) => word.speaker)).size < 2) return assigned;
  const sorted = [...words].sort((a, b) => a.startMs - b.startMs);
  const order = new Map<number, number>();
  for (const line of [...lines].sort((a, b) => a.startMs - b.startMs)) {
    const talk = new Map<number, number>();
    let nearest: { speaker: number; gap: number } | null = null;
    for (const word of sorted) {
      const overlap = Math.min(line.endMs, word.endMs) - Math.max(line.startMs, word.startMs);
      if (overlap > 0) talk.set(word.speaker, (talk.get(word.speaker) ?? 0) + overlap);
      const gap = Math.max(word.startMs - line.endMs, line.startMs - word.endMs, 0);
      if (!nearest || gap < nearest.gap) nearest = { speaker: word.speaker, gap };
    }
    const heard = [...talk.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? nearest?.speaker;
    if (heard === undefined) continue;
    if (!order.has(heard)) order.set(heard, order.size);
    assigned.set(line.id, `speaker_${order.get(heard)}`);
  }
  return assigned;
}
