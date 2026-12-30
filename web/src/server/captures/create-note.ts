import { getDb } from '@/db/client';
import { pid } from '@/db/ids';
import * as capturesRepo from '@/db/repo/captures';
import * as projectsRepo from '@/db/repo/projects';
import { noteTitleFromText } from '@/lib/captures/note-title';
import { NOTE_MAX_BYTES } from '@/server/captures/edit-note';
import { publishSync } from '@/server/drops-hub';
import { captureKey, deleteObject, putObject } from '@/server/r2';
import { guardUserQuota, refundUserQuota } from '@/server/rate-limit';
import { projectAccess } from '@/server/project-sharing';
import { noteEntry } from '@/server/vault';
import { flushOutboxEvent, outboxEvent, webhookEnv, webhookItem } from '@/server/webhooks';

export type CreateNoteResult =
  | { ok: true; id: string; title: string; folderId: string | null; createdAt: number }
  | { ok: false; reason: 'empty' | 'too_large' | 'no_project' }
  | { ok: false; reason: 'quota'; response: Response };

/**
 * A note the user wrote, pasted or dropped in the web app. Stored like a note
 * from one of their Macs (the Markdown in R2, its text on the row for search),
 * with no device and no app name, so it reads as theirs and every signed-in Mac
 * brings it in. With `savedBy`, an assistant's note, shown and logged as its own.
 */
export async function createNote(args: { userId: string; text: string; title?: string; folderId?: string | null; savedBy?: { id: string; name: string } }): Promise<CreateNoteResult> {
  const { userId, text } = args;
  if (!text.trim()) return { ok: false, reason: 'empty' };
  const body = new TextEncoder().encode(text);
  if (body.byteLength > NOTE_MAX_BYTES) return { ok: false, reason: 'too_large' };
  const db = getDb();
  const folderId = args.folderId ?? null;
  if (folderId && !(await projectsRepo.canUseProject(db, userId, folderId))) return { ok: false, reason: 'no_project' };

  // Filed in a project with other people, by someone who works in it: they read it from the start.
  const shared = (await projectAccess(db, userId, folderId))?.shares ?? false;

  const chargedAt = Date.now();
  const overQuota = await guardUserQuota(userId, 'capture-sync', chargedAt);
  if (overQuota) return { ok: false, reason: 'quota', response: overQuota };

  const id = pid('cap');
  const r2Key = captureKey({ userId, captureId: id, ext: 'md' });
  const title = args.title?.replace(/\s+/g, ' ').trim() || noteTitleFromText(text);
  // Its capture.created event is written with the note, so it goes out even if this request dies next.
  const created = outboxEvent(db, userId, 'capture.created', webhookItem({ id, kind: 'note', title, createdAt: chargedAt }), chargedAt);
  try {
    await putObject(r2Key, body, 'text/markdown');
    const note = capturesRepo.createStatement(db, {
      id,
      userId,
      kind: 'note',
      captureMode: 'note',
      source: 'web',
      // Written by the person in Eavesy, so it is never taken for an assistant's note saved before that was recorded.
      ...(args.savedBy ? { appName: args.savedBy.name, savedByConnectionId: args.savedBy.id } : { noteAuthor: 'person' as const }),
      title,
      r2Key,
      contentType: 'text/markdown',
      bytes: body.byteLength,
      transcript: text,
      transcriptStatus: 'complete',
      folderId,
      shared,
      createdAt: chargedAt,
    });
    await db.batch([note.insert, noteEntry(db, id, { userId, agent: null, connection: args.savedBy?.name ?? null }, 'created', null, { now: chargedAt }), created.insert]);
  } catch (error) {
    await deleteObject(r2Key).catch((cause: unknown) => console.warn('[captures] orphan cleanup failed', r2Key, cause));
    await refundUserQuota(userId, 'capture-sync', chargedAt);
    throw error;
  }
  await publishSync(userId, null);
  await flushOutboxEvent(webhookEnv(), created.row);
  return { ok: true, id, title, folderId, createdAt: chargedAt };
}
