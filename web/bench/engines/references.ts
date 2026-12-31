import type { Turn } from './score';

/** A pause this long ends a speaker's turn. */
const TURN_GAP_S = 0.5;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name]);
}

/**
 * The first `seconds` of an AMI meeting as turns in time order, from its
 * word files (one per speaker). Punctuation, sounds such as coughs, and words
 * broken off halfway are left out.
 */
export function amiReference(tracks: readonly { speaker: string; xml: string }[], seconds: number): Turn[] {
  const turns: { speaker: string; start: number; text: string[] }[] = [];
  for (const { speaker, xml } of tracks) {
    let turn: (typeof turns)[number] | null = null;
    let last = 0;
    for (const [, attributes, text] of xml.matchAll(/<w\s([^>]*[^/])>([^<]*)<\/w>/g)) {
      if (/\b(punc|trunc)="true"/.test(attributes)) continue;
      const start = Number(/\bstarttime="([\d.]+)"/.exec(attributes)?.[1] ?? NaN);
      const end = Number(/\bendtime="([\d.]+)"/.exec(attributes)?.[1] ?? NaN);
      if (Number.isNaN(start) || Number.isNaN(end) || end > seconds) continue;
      if (!turn || start - last > TURN_GAP_S) {
        turn = { speaker, start, text: [] };
        turns.push(turn);
      }
      turn.text.push(decode(text.trim()));
      last = end;
    }
  }
  return turns.sort((a, b) => a.start - b.start).map((turn) => ({ speaker: turn.speaker, text: turn.text.join(' ') }));
}

/** FLEURS test sentences (id, file, sentence as written, ...), one reading of each. */
export function fleursRows(tsv: string): { file: string; text: string }[] {
  const seen = new Set<string>();
  const rows: { file: string; text: string }[] = [];
  for (const line of tsv.split('\n')) {
    const [id, file, text] = line.split('\t');
    if (!id || !file || !text || seen.has(id)) continue;
    seen.add(id);
    rows.push({ file, text });
  }
  return rows;
}
