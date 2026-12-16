/**
 * What Return does inside a list while editing a note: the next line starts
 * with the same marker (the next number, an empty checkbox), and Return on an
 * empty item ends the list. Null when the caret isn't in a list item, so the
 * field does what it always does.
 */
export function continueList(value: string, caret: number): { value: string; caret: number } | null {
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
  const nextBreak = value.indexOf('\n', caret);
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
  const line = value.slice(lineStart, lineEnd);
  const match = /^(\s*)(?:([-*+])|(\d{1,3})([.)]))\s+(\[[ xX]\]\s+)?/.exec(line);
  if (!match || caret < lineStart + match[0].length) return null;
  const [marker, indent, bullet, number, close, box] = match;
  // Return on an item with nothing in it ends the list.
  if (!line.slice(marker.length).trim()) {
    return { value: value.slice(0, lineStart) + value.slice(lineEnd), caret: lineStart };
  }
  const next = `\n${indent}${bullet ?? `${Number(number) + 1}${close}`} ${box ? '[ ] ' : ''}`;
  return { value: value.slice(0, caret) + next + value.slice(caret), caret: caret + next.length };
}

/** A list marker Return put at the start of a line: where the line starts, and the marker with its space. */
export interface AutoMarker { start: number; marker: string }

/** The marker `continueList` just added, to hand to `settleAutoMarker` on the next change. Null when it ended the list. */
export function autoMarkerOf(before: string, after: { value: string; caret: number }): AutoMarker | null {
  if (after.value.length <= before.length) return null;
  const start = after.value.lastIndexOf('\n', after.caret - 1) + 1;
  return { start, marker: after.value.slice(start, after.caret) };
}

const TYPED_MARKER = /^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/;
/** The start of a marker someone may still be typing: "-", "2", "2.", "- [", "- [ ]". */
const PARTIAL_MARKER = /^\s*(?:[-*+]|\d{1,3}[.)]?)?(?:\s+(?:\[[ xX]?\]?)?)?$/;

/**
 * After Return added a marker, the next thing typed or pasted may bring its
 * own ("- " typed out of habit, or a pasted list). The one Return added then
 * goes, so the line reads "- item" and not "- - item". `auto` comes back while
 * a marker may still be on its way, and null once the line has settled.
 */
export function settleAutoMarker(value: string, caret: number, auto: AutoMarker): { value: string; caret: number; auto: AutoMarker | null } {
  const { start, marker } = auto;
  const atLineStart = start === 0 || value[start - 1] === '\n';
  if (!atLineStart || !value.startsWith(marker, start)) return { value, caret, auto: null };
  const nextBreak = value.indexOf('\n', start);
  const rest = value.slice(start + marker.length, nextBreak === -1 ? value.length : nextBreak);
  if (TYPED_MARKER.test(rest)) {
    // The indent stays, so a nested item stays nested.
    const from = start + (/^\s*/.exec(marker)?.[0].length ?? 0);
    const cut = start + marker.length - from;
    return { value: value.slice(0, from) + value.slice(from + cut), caret: caret >= from + cut ? caret - cut : caret, auto: null };
  }
  return { value, caret, auto: PARTIAL_MARKER.test(rest) ? auto : null };
}

/** The one edit that turns `before` into `after`: replace `[from, to)` of `before` with `text`. */
export function diffEdit(before: string, after: string): { from: number; to: number; text: string } {
  let from = 0;
  const max = Math.min(before.length, after.length);
  while (from < max && before[from] === after[from]) from += 1;
  let tail = 0;
  while (tail < max - from && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  return { from, to: before.length - tail, text: after.slice(from, after.length - tail) };
}

/**
 * Makes an edit in a text field the way typing does, so Undo steps back
 * through it (setting the value directly would empty the field's undo
 * history). False when the browser won't, and the caller sets the value itself.
 */
export function editLikeTyping(el: HTMLTextAreaElement, before: string, after: { value: string; caret: number }): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function' || el.value !== before) return false;
  const { from, to, text } = diffEdit(before, after.value);
  el.focus();
  el.setSelectionRange(from, to);
  const done = text ? document.execCommand('insertText', false, text) : from === to || document.execCommand('delete');
  if (!done || el.value !== after.value) return false;
  el.setSelectionRange(after.caret, after.caret);
  return true;
}
