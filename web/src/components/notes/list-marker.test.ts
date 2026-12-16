import { describe, expect, test } from 'bun:test';
import { autoMarkerOf, continueList, settleAutoMarker } from './list-continue';

/** Return at the end of `text`, then `typed` one key at a time, as the note field does it. */
function returnThenType(text: string, typed: string): string {
  const next = continueList(text, text.length)!;
  let value = next.value;
  let caret = next.caret;
  let auto = autoMarkerOf(text, next);
  for (const key of typed) {
    value = value.slice(0, caret) + key + value.slice(caret);
    caret += 1;
    if (auto) ({ value, caret, auto } = settleAutoMarker(value, caret, auto));
  }
  return value;
}

/** Return at the end of `text`, then `pasted` in one go. */
function returnThenPaste(text: string, pasted: string): string {
  const next = continueList(text, text.length)!;
  const value = next.value + pasted;
  return settleAutoMarker(value, value.length, autoMarkerOf(text, next)!).value;
}

describe('a marker typed or pasted after the one Return added', () => {
  test('typing the item alone keeps the marker Return added', () => {
    expect(returnThenType('- one', 'two')).toBe('- one\n- two');
    expect(returnThenType('1. one', 'two')).toBe('1. one\n2. two');
  });

  test('typing a marker out of habit does not double it', () => {
    expect(returnThenType('- one', '- two')).toBe('- one\n- two');
    expect(returnThenType('* one', '- two')).toBe('* one\n- two');
    expect(returnThenType('1. one', '2. two')).toBe('1. one\n2. two');
    expect(returnThenType('- [ ] one', '- [x] two')).toBe('- [ ] one\n- [x] two');
    expect(returnThenType('  - one', '- two')).toBe('  - one\n  - two');
  });

  test('a pasted list replaces the marker Return added; pasted words keep it', () => {
    expect(returnThenPaste('- one', '- two\n- three')).toBe('- one\n- two\n- three');
    expect(returnThenPaste('- one', 'two')).toBe('- one\n- two');
  });

  test('words that only start like a marker are left alone', () => {
    expect(returnThenType('- one', '-5 degrees')).toBe('- one\n- -5 degrees');
    expect(returnThenType('- one', '2024 plan')).toBe('- one\n- 2024 plan');
    expect(returnThenType('- one', 'a - b')).toBe('- one\n- a - b');
  });

  test('nested, numbered and task items keep their indent and take the marker that was typed', () => {
    expect(returnThenType('- a\n    - b', '* c')).toBe('- a\n    - b\n    * c');
    expect(returnThenType('  3) three', '9) nine')).toBe('  3) three\n  9) nine');
    expect(returnThenType('1. [ ] a', '2. [ ] b')).toBe('1. [ ] a\n2. [ ] b');
    // A task marker typed after a plain bullet turns the item into a task.
    expect(returnThenType('- a', '- [ ] b')).toBe('- a\n- [ ] b');
    // An unfinished checkbox is still the item's own text.
    expect(returnThenType('- a', '[ ] b')).toBe('- a\n- [ ] b');
  });

  test('a multi-line paste after Return loses only the one marker Return added', () => {
    expect(returnThenPaste('1. one', '2. two\n3. three\n\nAfter')).toBe('1. one\n2. two\n3. three\n\nAfter');
    expect(returnThenPaste('- one', 'plain\n- nested paste')).toBe('- one\n- plain\n- nested paste');
    expect(returnThenPaste('- one', '# Heading\n- x')).toBe('- one\n- # Heading\n- x');
  });

  test('text below the new line is never touched', () => {
    const before = '- one\n- - kept on purpose';
    const next = continueList(before, 5)!;
    const auto = autoMarkerOf(before, next)!;
    const typed = next.value.slice(0, next.caret) + '- ' + next.value.slice(next.caret);
    expect(settleAutoMarker(typed, next.caret + 2, auto).value).toBe('- one\n- \n- - kept on purpose');
  });

  test('once the line has settled, a later marker on it is not touched', () => {
    const settled = settleAutoMarker('- one\n- two', 11, { start: 6, marker: '- ' });
    expect(settled.auto).toBeNull();
    expect(settleAutoMarker('- one\nplain', 11, { start: 6, marker: '- ' })).toEqual({ value: '- one\nplain', caret: 11, auto: null });
  });

  test('Return that ends the list leaves no marker to settle', () => {
    const text = '- one\n- ';
    expect(autoMarkerOf(text, continueList(text, text.length)!)).toBeNull();
  });
});
