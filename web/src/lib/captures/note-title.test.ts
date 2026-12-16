import { describe, expect, test } from 'bun:test';
import { isAutomaticNoteTitle, noteTitleAfterEdit, noteTitleFromText } from './note-title';

describe('noteTitleFromText', () => {
  test('takes the first line with words, without heading marks, cut at 80 characters', () => {
    expect(noteTitleFromText('\n\n## Launch   plan\n\n- ship')).toBe('Launch plan');
    expect(noteTitleFromText('   ')).toBe('Note');
    expect(noteTitleFromText('x'.repeat(100))).toBe(`${'x'.repeat(79)}…`);
  });
});

describe('noteTitleAfterEdit', () => {
  test('a title nobody chose follows the text', () => {
    expect(noteTitleAfterEdit({ current: 'Note', before: 'buy milk', after: 'buy oat milk', sent: 'Note' })).toBe('buy oat milk');
    expect(noteTitleAfterEdit({ current: 'buy milk', before: 'buy milk', after: 'call Sam\nbuy milk' })).toBe('call Sam');
    // The Mac echoing the old first line back is not a choice either.
    expect(noteTitleAfterEdit({ current: 'buy milk', before: 'buy milk', after: 'call Sam', sent: 'buy milk' })).toBe('call Sam');
  });

  test('a title someone chose is kept when the text changes, even if the Mac sends its placeholder', () => {
    expect(noteTitleAfterEdit({ current: 'Shopping', before: 'buy milk', after: 'buy oat milk', sent: 'Note' })).toBeUndefined();
    expect(noteTitleAfterEdit({ current: 'Shopping', before: 'buy milk', after: 'buy oat milk' })).toBeUndefined();
  });

  test('a new title sent with the edit is taken', () => {
    expect(noteTitleAfterEdit({ current: 'Note', before: 'buy milk', after: 'buy milk', sent: 'Groceries' })).toBe('Groceries');
  });

  test('nothing to do when the first line did not change', () => {
    expect(noteTitleAfterEdit({ current: 'buy milk', before: 'buy milk', after: 'buy milk\nand bread', sent: 'Note' })).toBeUndefined();
  });

  test('isAutomaticNoteTitle', () => {
    expect(isAutomaticNoteTitle('Note', 'anything')).toBe(true);
    expect(isAutomaticNoteTitle('', 'anything')).toBe(true);
    expect(isAutomaticNoteTitle('anything', '# anything\nmore')).toBe(true);
    expect(isAutomaticNoteTitle('My title', 'anything')).toBe(false);
  });
});
