import { describe, expect, test } from 'bun:test';
import { continueList } from './list-continue';
import { noteBlocks } from './note-markdown';

describe('noteBlocks', () => {
  test('a plain note stays one block with its line breaks', () => {
    expect(noteBlocks('first line\nsecond line')).toEqual([{ type: 'text', text: 'first line\nsecond line' }]);
  });

  test('headings, lists, tasks, quotes and code are laid out', () => {
    const blocks = noteBlocks('# Plan\n\n- one\n- [ ] two\n- [x] three\n\n1. a\n2. b\n\n> said\n> twice\n\n```\ncode # not a heading\n```\n---\nend');
    expect(blocks.map((block) => block.type)).toEqual(['heading', 'list', 'list', 'quote', 'code', 'rule', 'text']);
    expect(blocks[1]).toEqual({
      type: 'list',
      ordered: false,
      items: [
        { text: 'one', checked: null, marker: '•' },
        { text: 'two', checked: false, marker: '•' },
        { text: 'three', checked: true, marker: '•' },
      ],
    });
    expect(blocks[2]).toMatchObject({ ordered: true, items: [{ marker: '1.' }, { marker: '2.' }] });
    expect(blocks[3]).toEqual({ type: 'quote', text: 'said\ntwice' });
    expect(blocks[4]).toEqual({ type: 'code', text: 'code # not a heading' });
  });

  test('a hashtag or an unclosed fence is still text', () => {
    expect(noteBlocks('#idea without a space\n```\nnever closed')).toEqual([
      { type: 'text', text: '#idea without a space\n```\nnever closed' },
    ]);
  });
});

describe('continueList', () => {
  const at = (text: string) => continueList(text, text.length);

  test('Return in a list starts the next item', () => {
    expect(at('- milk')).toEqual({ value: '- milk\n- ', caret: 9 });
    expect(at('  3) third')?.value).toBe('  3) third\n  4) ');
    expect(at('- [x] done')?.value).toBe('- [x] done\n- [ ] ');
  });

  test('Return on an empty item ends the list', () => {
    expect(at('- milk\n- ')).toEqual({ value: '- milk\n', caret: 7 });
  });

  test('outside a list the field is left alone', () => {
    expect(at('just a sentence')).toBeNull();
    expect(continueList('- milk', 1)).toBeNull();
  });
});
