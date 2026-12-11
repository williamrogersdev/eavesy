import { ON_LINUX } from './platform';

/** "Cmd+Shift+D" → "⌘⇧D"; fn on its own → "fn"; fn with a key → "fn Space". Spelled "Super+Shift+D" on Linux. */
export function prettyAccel(accel: string): string {
  const caps = accel
    .split('+')
    .map((p) => {
      const k = p.trim().toLowerCase();
      if (k === 'cmd' || k === 'command' || k === 'super' || k === 'meta')
        return ON_LINUX ? 'Super' : '⌘';
      if (k === 'shift') return ON_LINUX ? 'Shift' : '⇧';
      if (k === 'alt' || k === 'option') return ON_LINUX ? 'Alt' : '⌥';
      if (k === 'ctrl' || k === 'control') return ON_LINUX ? 'Ctrl' : '⌃';
      if (k === 'fn') return 'fn';
      return p.trim().length === 1 ? p.trim().toUpperCase() : p.trim();
    });
  if (caps[0] === 'fn' && caps.length > 1) return `fn ${caps.slice(1).join('')}`;
  return caps.join(ON_LINUX ? '+' : '');
}
