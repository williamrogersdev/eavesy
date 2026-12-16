/** A note's own limit. */
export const NOTE_DROP_MAX_BYTES = 1024 * 1024;

const TEXT_NAME = /\.(md|markdown|txt|text|csv|tsv|json|ya?ml|log|org|rst)$/i;

/** True for a file whose words can go into a note as they are. */
export function isTextFile(file: Pick<File, 'name' | 'type' | 'size'>): boolean {
  if (file.size > NOTE_DROP_MAX_BYTES) return false;
  return file.type.startsWith('text/') || file.type === 'application/json' || TEXT_NAME.test(file.name);
}

/**
 * The text of the files dropped or pasted onto a note, in order, with the
 * names of the ones that are not text (a picture, a recording, something too
 * big), which are left out. Several files are separated by a blank line.
 */
export async function droppedText(files: Pick<File, 'name' | 'type' | 'size' | 'text'>[]): Promise<{ text: string; skipped: string[] }> {
  const parts: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    if (!isTextFile(file)) { skipped.push(file.name || 'A file'); continue; }
    const text = (await file.text()).replace(/\r\n?/g, '\n').trimEnd();
    // Bytes that are not text decode to U+FFFD: a file full of them is not one to put in a note.
    if (!text.trim() || (text.match(/�/g)?.length ?? 0) > text.length / 20) { skipped.push(file.name || 'A file'); continue; }
    parts.push(text);
  }
  return { text: parts.join('\n\n'), skipped };
}
