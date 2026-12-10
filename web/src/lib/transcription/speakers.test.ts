import { describe, expect, test } from 'bun:test';
import { assignSpeakers, spokenWords } from './speakers';

const reply = (words: unknown[]) => ({ results: { channels: [{ alternatives: [{ words }] }] } });
const word = (start: number, end: number, speaker: number) => ({ word: 'w', start, end, speaker });

describe('speaker labels', () => {
  test('reads the words that carry a speaker and skips the rest', () => {
    expect(spokenWords(reply([word(0.5, 1, 0), { word: 'x', start: 1, end: 2 }, word(3, 2, 1), 'junk']))).toEqual([
      { startMs: 500, endMs: 1000, speaker: 0 },
    ]);
    expect(spokenWords(null)).toEqual([]);
    expect(spokenWords({ results: {} })).toEqual([]);
  });

  test('gives each line the voice that talks for most of it, numbered by who speaks first', () => {
    const words = spokenWords(reply([word(0, 2, 3), word(2, 4, 3), word(4.2, 6, 1), word(6, 9, 1), word(9.5, 11, 3)]));
    const lines = [
      { id: 'a', startMs: 0, endMs: 4_000 },
      // Mostly the second voice, with the tail of the first.
      { id: 'b', startMs: 3_500, endMs: 9_000 },
      { id: 'c', startMs: 9_400, endMs: 11_000 },
      // Nobody was heard here: the nearest voice.
      { id: 'd', startMs: 12_000, endMs: 13_000 },
    ];
    expect([...assignSpeakers(lines, words)]).toEqual([['a', 'speaker_0'], ['b', 'speaker_1'], ['c', 'speaker_0'], ['d', 'speaker_0']]);
  });

  test('leaves a single voice unlabelled', () => {
    const words = spokenWords(reply([word(0, 2, 0), word(2, 4, 0)]));
    expect(assignSpeakers([{ id: 'a', startMs: 0, endMs: 4_000 }], words).size).toBe(0);
    expect(assignSpeakers([{ id: 'a', startMs: 0, endMs: 4_000 }], []).size).toBe(0);
  });
});
