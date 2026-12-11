import { expect, test } from 'bun:test';
import { lastStart } from './transcript-player';

test('playback is placed at the last line that began', () => {
  const starts = [0, 4_000, 4_000, 9_500];
  expect(lastStart(starts, 4_000)).toBe(4_000);
  expect(lastStart(starts, 9_499)).toBe(4_000);
  expect(lastStart(starts, 60_000)).toBe(9_500);
});

test('0 means not started, so a first line at 0 still counts once it plays', () => {
  expect(lastStart([0, 4_000], 0)).toBe(0);
  expect(lastStart([0, 4_000], 300)).toBe(1);
  expect(lastStart([2_000], 300)).toBe(1);
  expect(lastStart([], 300)).toBe(1);
});
