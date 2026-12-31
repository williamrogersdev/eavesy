import { getDb } from '@/db/client';
import { noteTitleAfterEdit } from '@/lib/captures/note-title';
import { pid } from '@/db/ids';
import * as capturesRepo from '@/db/repo/captures';
import type { Capture } from '@/db/repo/captures';
import { publishSync } from '@/server/drops-hub';
import { captureKey, deleteObject, putObject } from '@/server/r2';
import { guardUserQuota, refundUserQuota } from '@/server/rate-limit';

/** The Mac's own limit for a note (`/api/devices/captures`). */
export const NOTE_MAX_BYTES = 1024 * 1024;

export type EditNoteResult =
  | { ok: true; updatedAt: number; unchanged?: true }
  | { ok: false; reason: 'not_found' | 'too_large' }
  | { ok: false; reason: 'conflict'; updatedAt?: number }
  | { ok: false; reason: 'quota'; response: Response };

/**
 * Replaces a note's text from the web, the same way an edit from one of the
 * user's Macs does (`PUT /api/devices/captures`): the new text goes to an
 * object of its own and the row moves to it in one write, a note changed since
 * the editor opened it (`ifUpdatedAt`) is never overwritten, and the user's
 * Macs are told so they bring the edit in.
 */
export async function editNote(args: {
  /** Who edits: the note's owner, or a teammate who may (server/vault.ts `mayChange`). */
  userId: string;
  note: Capture;
  text: string;
  /** The change time the editor started from. */
  ifUpdatedAt?: number;
}): Promise<EditNoteResult> {
  const { userId, note, text, ifUpdatedAt } = args;
  if (note.kind !== 'note' || note.deletedAt !== null) return { ok: false, reason: 'not_found' };
  // Already this text (a save retried after its reply was lost): nothing is overwritten, so it is not a conflict.
  if (note.transcript === text) return { ok: true, updatedAt: note.updatedAt, unchanged: true };
  if (ifUpdatedAt !== undefined && note.updatedAt > ifUpdatedAt) {
    return { ok: false, reason: 'conflict', updatedAt: note.updatedAt };
  }
  const body = new TextEncoder().encode(text);
  if (body.byteLength > NOTE_MAX_BYTES) return { ok: false, reason: 'too_large' };

  const chargedAt = Date.now();
  const overQuota = await guardUserQuota(userId, 'capture-sync', chargedAt);
  if (overQuota) return { ok: false, reason: 'quota', response: overQuota };

  const db = getDb();
  const r2Key = captureKey({ userId: note.userId, captureId: `${note.id}-${pid('v')}`, ext: 'md' });
  const discard = async () => {
    await deleteObject(r2Key).catch((cause: unknown) => console.warn('[captures] orphan cleanup failed', r2Key, cause));
    await refundUserQuota(userId, 'capture-sync', chargedAt);
  };
  // The row moves only from the object it pointed at when read, so of two
  // edits racing, each removes exactly the object it replaced.
  let current: { r2Key: string } = note;
  try {
    await putObject(r2Key, body, 'text/markdown');
    for (let attempt = 0; attempt < 3; attempt++) {
      const change = await capturesRepo.personEdit(db, userId, note.id, current.r2Key);
      const updatedAt = await capturesRepo.replaceNote(db, {
        captureId: note.id,
        userId: note.userId,
        text,
        bytes: body.byteLength,
        r2Key,
        ifR2Key: current.r2Key,
        ifNotUpdatedAfter: ifUpdatedAt,
        // A title that was only ever the first line follows it; one someone chose is kept.
        title: noteTitleAfterEdit({ current: note.title, before: note.transcript, after: text }),
        change,
      });
      if (updatedAt !== null) {
        const replaced = current.r2Key;
        await publishSync(note.userId, null);
        if (!change) await deleteObject(replaced).catch((cause: unknown) => console.error('[captures] replaced note object left behind', replaced, cause));
        return { ok: true, updatedAt };
      }
      const now = await capturesRepo.get(db, { captureId: note.id, userId: note.userId });
      if (!now || now.kind !== 'note') {
        await discard();
        return { ok: false, reason: 'not_found' };
      }
      if (ifUpdatedAt !== undefined && now.updatedAt > ifUpdatedAt) {
        await discard();
        return { ok: false, reason: 'conflict', updatedAt: now.updatedAt };
      }
      current = now;
    }
  } catch (error) {
    await discard();
    throw error;
  }
  await discard();
  return { ok: false, reason: 'conflict' };
}
