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
  const spoken = tracks.flatMap(({ speaker, xml }) =>
    [...xml.matchAll(/<w\s([^>]*[^/])>([^<]*)<\/w>/g)].flatMap(([, attributes, text]) => {
      if (/\b(punc|trunc)="true"/.test(attributes)) return [];
      const start = Number(/\bstarttime="([\d.]+)"/.exec(attributes)?.[1] ?? NaN);
      const end = Number(/\bendtime="([\d.]+)"/.exec(attributes)?.[1] ?? NaN);
      return end <= seconds && !Number.isNaN(start) ? [{ speaker, start, end, text: decode(text.trim()) }] : [];
    }),
  );
  const turns: { speaker: string; end: number; text: string }[] = [];
  for (const word of spoken.sort((a, b) => a.start - b.start)) {
    const turn = turns.at(-1);
    if (turn?.speaker === word.speaker && word.start - turn.end <= TURN_GAP_S) {
      turn.text += ` ${word.text}`;
      turn.end = word.end;
    } else {
      turns.push({ speaker: word.speaker, end: word.end, text: word.text });
    }
  }
  return turns.map(({ speaker, text }) => ({ speaker, text }));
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
