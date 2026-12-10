import { describe, expect, test } from 'bun:test';
import { linuxWords, platformWords } from './platform-words';

describe('linuxWords', () => {
  test('spells shortcuts out', () => {
    expect(linuxWords(`title="Open (⌘J)"`)).toBe(`title="Open (Ctrl+J)"`);
    expect(linuxWords(`<Kbd keys="⌘⇧Space" />`)).toBe(`<Kbd keys="Ctrl+Shift+Space" />`);
    expect(linuxWords(`'⌘⌫'`)).toBe(`'Ctrl+⌫'`);
    expect(linuxWords('press ⌘V to paste')).toBe('press Ctrl+V to paste');
    expect(linuxWords(`title="Settings (⌘,)"`)).toBe(`title="Settings (Ctrl+,)"`);
  });

  test('a modifier on its own has nothing joined to it', () => {
    expect(linuxWords(`Add ⌘ or ⌃ to it`)).toBe('Add Ctrl or Ctrl to it');
  });

  test('says computer, and leaves names in code alone', () => {
    expect(linuxWords('It stays on this Mac.')).toBe('It stays on this computer.');
    expect(linuxWords(`'Reveal in Finder', run: () => revealInFinder(id)`)).toBe(`'Reveal in Files', run: () => revealInFinder(id)`);
    expect(linuxWords('MacApp machine Macro')).toBe('MacApp machine Macro');
  });

  test('a Mac build is left as written', () => {
    expect(platformWords(false).transform('⌘V', '/src/hud.tsx')).toBeNull();
    expect(platformWords(true).transform('⌘V', '/src/hud.tsx')?.code).toBe('Ctrl+V');
    expect(platformWords(true).transform(`cmd: '⌘'`, '/web/src/components/launcher/shortcut-keys.ts')).toBeNull();
  });
});
