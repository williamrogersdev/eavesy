import { describe, expect, test } from 'bun:test';
import { splitKeys } from './kbd';
import { draftAfterSave, enterGoes, noteText, pasteSize, shouldCollapse } from './composer';

describe('splitKeys', () => {
  test('splits modifier glyphs from the key name', () => {
    expect(splitKeys('⌘⇧Space')).toEqual(['⌘', '⇧', 'Space']);
    expect(splitKeys('⌘V')).toEqual(['⌘', 'V']);
    expect(splitKeys('fn')).toEqual(['fn']);
    expect(splitKeys('fn Space')).toEqual(['fn', 'Space']);
    expect(splitKeys('fn ⌥Space')).toEqual(['fn', '⌥', 'Space']);
    expect(splitKeys(['⌃', '/'])).toEqual(['⌃', '/']);
  });
});

describe('composer text', () => {
  test('collapses long or many-line pastes only', () => {
    expect(shouldCollapse('a short note')).toBe(false);
    expect(shouldCollapse('x'.repeat(281))).toBe(true);
    expect(shouldCollapse('1\n2\n3\n4\n5\n6\n7')).toBe(true);
  });

  test('says how much was pasted', () => {
    expect(pasteSize('a')).toBe('1 line · 1 character');
    expect(pasteSize('ab\ncd')).toBe('2 lines · 5 characters');
  });

  test('joins the typed draft and the collapsed paste', () => {
    expect(noteText('  intro ', 'pasted body\n')).toBe('intro\n\npasted body');
    expect(noteText('', null)).toBe('');
    expect(noteText('just typed', null)).toBe('just typed');
  });

  test('in the ask bar, Return asks about typed words but saves pasted ones', () => {
    expect(enterGoes({ pastedIn: false, askAlways: false })).toBe('ask');
    // The clipboard may hold anything: it is never sent to Eavesy by Return alone.
    expect(enterGoes({ pastedIn: true, askAlways: false })).toBe('save');
    // In the conversation you are replying, so Return asks either way.
    expect(enterGoes({ pastedIn: true, askAlways: true })).toBe('ask');
  });

  test('keeps only what changed while a save was in flight', () => {
    expect(draftAfterSave('buy milk', 'buy milk')).toBe('');
    expect(draftAfterSave('buy milk and eggs', 'buy milk')).toBe('and eggs');
    // The saved text itself was edited: leave it to the user.
    expect(draftAfterSave('buy oat milk', 'buy milk')).toBe('buy oat milk');
    expect(draftAfterSave('', 'buy milk')).toBe('');
  });
});
