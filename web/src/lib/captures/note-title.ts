/** What the Mac calls every quick note, and what a note with no words is called. */
export const NOTE_PLACEHOLDER_TITLE = 'Note';

/** A note's first line, without Markdown heading marks, as its title. */
export function noteTitleFromText(text: string): string {
  const line = text
    .split('\n')
    .map((part) => part.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!line) return NOTE_PLACEHOLDER_TITLE;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/**
 * True when nobody chose this title: it is missing, the placeholder, or the
 * first line of the text it was made from. Such a title follows the text; one
 * a person or an assistant chose is kept.
 */
export function isAutomaticNoteTitle(title: string | null | undefined, text: string | null | undefined): boolean {
  const given = title?.trim();
  return !given || given === NOTE_PLACEHOLDER_TITLE || given === noteTitleFromText(text ?? '');
}

/**
 * The title a note takes when its text changes from `before` to `after`.
 * `sent` is what the editor sent along, if anything (the Mac always sends its
 * own title, which is the placeholder for a quick note). Undefined means leave
 * the title as it is.
 */
export function noteTitleAfterEdit(args: { current: string; before: string | null; after: string; sent?: string | null }): string | undefined {
  const sent = args.sent?.trim();
  // A title the editor chose itself: not the placeholder and not just the old first line echoed back.
  if (sent && !isAutomaticNoteTitle(sent, args.before) && sent !== args.current) return sent;
  if (!isAutomaticNoteTitle(args.current, args.before)) return undefined;
  const next = noteTitleFromText(args.after);
  return next === args.current ? undefined : next;
}
