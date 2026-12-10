import { describe, expect, it } from 'bun:test';
import { holdsPaste, pastedNote, readsAsNote, withPaste, wordsOverFiles } from './pasted-note';

describe('readsAsNote', () => {
  it('keeps several lines, or more than anyone searches for', () => {
    expect(readsAsNote('Call Priya\nBook the room')).toBe(true);
    expect(readsAsNote('We agreed to hold the price for two years, as long as the search date is in writing by the end of the month.')).toBe(true);
  });

  it('leaves names, titles, links and paths to search', () => {
    expect(readsAsNote('Weekly design sync')).toBe(false);
    expect(readsAsNote('  onboarding email \n')).toBe(false);
    expect(readsAsNote(`https://example.com/${'a'.repeat(200)}`)).toBe(false);
  });
});

describe('wordsOverFiles', () => {
  it('keeps the words of a table or a document that brought its picture', () => {
    expect(wordsOverFiles('Name\tSeats\nAcme\t12', [{ name: 'image.png' }])).toBe(true);
    expect(wordsOverFiles('Call Priya\nBook the room', [])).toBe(true);
  });

  it('keeps the files when the words only name them', () => {
    const files = [{ name: 'deck v2.pdf' }, { name: 'photo.png' }];
    expect(wordsOverFiles('deck v2.pdf\nphoto.png', files)).toBe(false);
    expect(wordsOverFiles('/Users/sam/deck v2.pdf\r\n/Users/sam/photo.png', files)).toBe(false);
    expect(wordsOverFiles('image.png', [{ name: 'image.png' }])).toBe(false);
  });
});

describe('a note pasted into search', () => {
  const pasted = pastedNote('Costs $& and $1\n\n- one\n- two\n');

  it('reads as one line and is saved with its own', () => {
    expect(pasted.flat).toBe('Costs $& and $1 - one - two');
    expect(withPaste(pasted.flat, pasted)).toBe('Costs $& and $1\n\n- one\n- two');
    expect(withPaste(`For Sam: ${pasted.flat}`, pasted)).toBe('For Sam: Costs $& and $1\n\n- one\n- two');
  });

  it('is saved as it reads once it has been edited', () => {
    expect(holdsPaste('Costs one', pasted)).toBe(false);
    expect(withPaste('Costs one', pasted)).toBe('Costs one');
    expect(withPaste('anything', null)).toBe('anything');
  });
});
