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
