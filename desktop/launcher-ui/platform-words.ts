/**
 * The launcher's words are written for a Mac. A Linux build says the same
 * things in Linux's: key names spelled out, and "computer" for "Mac".
 *
 * Done to the source as it is built, so there is one set of strings to write
 * and nothing to look up as it runs. Files that work keys out themselves are
 * left alone; they ask `ON_LINUX`.
 */
const KEY_FILES = ['/shortcut-keys.ts', '/launcher/accel.ts', '/ui/kbd.tsx', '/launcher/platform.ts'];

const KEYS: Record<string, string> = { '⌘': 'Ctrl', '⌃': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' };

const WORDS: [RegExp, string][] = [
  [/\b(this|that|This|That) Mac\b/g, '$1 computer'],
  [/\b(your|Your) (other )?Mac(s?)\b/g, '$1 $2computer$3'],
  [/\bthe Mac app\b/g, 'the app'],
  [/\b(in|In) Finder\b/g, '$1 Files'],
  [/\bSystem Settings\b/g, 'Settings'],
  [/\bmacOS\b(?=[^'"`\n]*\b(asks|may ask|will both|Privacy)\b)/g, 'your desktop'],
  [/\bScreen Recording & Accessibility in macOS Privacy settings\b/g, 'screen sharing when your desktop asks'],
];

export function linuxWords(source: string): string {
  let out = source.replace(/[⌘⌃⌥⇧]+(?=(,(?=['")])|[^\s'"`<>{}(),.;:]?))/g, (glyphs: string, next: string) => {
    const names = [...glyphs].map((glyph) => KEYS[glyph]).join('+');
    return next ? `${names}+` : names;
  });
  for (const [from, to] of WORDS) out = out.replace(from, to);
  return out;
}

/** The Vite plugin. `on` is whether this build is for Linux. */
export function platformWords(on: boolean) {
  return {
    name: 'eavesy-platform-words',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const file = id.split('?')[0].replaceAll('\\', '/');
      if (!on || !/\.tsx?$/.test(file) || file.includes('/node_modules/') || KEY_FILES.some((name) => file.endsWith(name))) return null;
      return { code: linuxWords(code), map: null };
    },
  };
}
