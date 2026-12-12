import { plainTranscript } from './history-model';

export function localTitle(body: string) {
  const first = body.trim().split(/\n|[.!?](?:\s|$)/, 1)[0]
    .replace(/^(?:um|uh|okay|so)[, ]+/i, '').trim();
  const words = first.split(/\s+/);
  const short = words.slice(0, 9).join(' ');
  return short.length > 64 ? Array.from(short).slice(0, 61).join('') + '…' : short + (words.length > 9 ? '…' : '');
}

export interface Passage { at: number | null; text: string }

/** Only jump to timestamps present in the recording. Never interpolate edited text. */
export function passages(raw: string, shown: string, duration: number): Passage[] {
  const fallback = [{ at: null, text: shown }];
  if (plainTranscript(raw) !== shown) return fallback;
  const body = raw.replace(/^# [^\n]*\n+(?:## Transcript\n+)?/, '').trim();
  const stamps = [...body.matchAll(/^(?:\*\*)?\[(\d{2}):([0-5]\d):([0-5]\d)\] /gm)];
  if (stamps[0]?.index !== 0) return fallback;
  const out: Passage[] = [];
  for (const [i, match] of stamps.entries()) {
    const at = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    if (at < (out.at(-1)?.at ?? 0) || (duration > 0 && at > duration)) return fallback;
    out.push({ at, text: plainTranscript(body.slice(match.index, stamps[i+1]?.index)) });
  }
  return out;
}

export function timedPhrases(text: string, offsets: [number, number][], duration: number): Passage[] | null {
  if (!offsets.length || offsets[0][1] !== 0) return null;
  const parts: Passage[] = [];
  for (const [i, [ms, start]] of offsets.entries()) {
    if (ms < 0 || (duration && ms > duration * 1000 + 500) || start >= text.length ||
      (i && (ms < offsets[i-1][0] || start <= offsets[i-1][1]))) return null;
    parts.push({ at: ms / 1000, text: text.slice(start, offsets[i+1]?.[1]).trim() });
  }
  return parts;
}
