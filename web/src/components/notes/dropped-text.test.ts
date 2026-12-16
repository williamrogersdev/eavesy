import { describe, expect, test } from 'bun:test';
import { droppedText, isTextFile, NOTE_DROP_MAX_BYTES } from './dropped-text';

const file = (name: string, type: string, body: string | Uint8Array) => new File([body], name, { type });

describe('droppedText', () => {
  test('reads text files in order, with unix line ends and a blank line between them', async () => {
    const read = await droppedText([file('a.md', 'text/markdown', '# One\r\n\r\n- a\r\n'), file('b.txt', '', 'Two')]);
    expect(read).toEqual({ text: '# One\n\n- a\n\nTwo', skipped: [] });
  });

  test('leaves out pictures, empty files and files that are not really text, by name', async () => {
    const read = await droppedText([
      file('shot.png', 'image/png', new Uint8Array([137, 80, 78, 71])),
      file('empty.txt', 'text/plain', '  \n'),
      file('binary.txt', 'text/plain', new Uint8Array(200).fill(0xff)),
      file('notes.md', '', 'kept'),
    ]);
    expect(read).toEqual({ text: 'kept', skipped: ['shot.png', 'empty.txt', 'binary.txt'] });
  });

  test('isTextFile goes by type or extension, and by size', () => {
    expect(isTextFile({ name: 'x', type: 'text/plain', size: 10 })).toBe(true);
    expect(isTextFile({ name: 'data.JSON', type: '', size: 10 })).toBe(true);
    expect(isTextFile({ name: 'clip.mp4', type: 'video/mp4', size: 10 })).toBe(false);
    expect(isTextFile({ name: 'big.md', type: 'text/markdown', size: NOTE_DROP_MAX_BYTES + 1 })).toBe(false);
  });
});
