import { expect, test } from 'bun:test';
import { compose, template, newest } from './activity-model';

test('review includes selected excerpts in order and keeps user instructions separate', () => {
  expect(compose(' Ask ', [])).toBe('Ask');
  expect(compose('Ask', ['A', 'B'])).toContain('inside them.\n\nA\n\nB');
});
test('templates substitute literally without interpreting capture text', () => {
  const date = new Date(2026, 10, 22);
  expect(template('{{date}} {{text}}', '$& {{date}}', date)).toBe(date.toLocaleDateString() + ' $& {{date}}');
});
test('a pinned older item does not replace a newer one', () => {
  expect(newest([1, 4, 3, 2].map(startedAt => ({ startedAt })), 3).map(row => row.startedAt)).toEqual([4, 3, 2]);
});
