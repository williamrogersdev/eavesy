/**
 * Telling something pasted to be kept from something pasted to be looked up.
 * Search has the keyboard when Eavesy opens, so ⌘V lands there either way.
 */

/** Words pasted into a search, as the field shows them (one line) and as they were copied. */
export interface PastedNote {
  flat: string;
  raw: string;
}

/** Longer than anyone searches for, though a name or a title still fits. */
const SEARCH_CHARS = 100;

/** Whether pasted text is a note to keep rather than words to search for. A link or a path is neither long nor a note. */
export function readsAsNote(text: string): boolean {
  const clean = text.trim();
  if (!/\s/.test(clean)) return false;
  return clean.includes('\n') || clean.length > SEARCH_CHARS;
}

export function pastedNote(text: string): PastedNote {
  return { flat: text.trim().replace(/\s+/g, ' '), raw: text.trim() };
}

/** Whether the search still holds what was pasted. */
export function holdsPaste(query: string, pasted: PastedNote | null): pasted is PastedNote {
  return !!pasted && query.includes(pasted.flat);
}

/** The query with the pasted words' own line breaks back, for saving or asking. */
export function withPaste(query: string, pasted: PastedNote | null): string {
  return holdsPaste(query, pasted) ? query.replace(pasted.flat, () => pasted.raw) : query;
}
