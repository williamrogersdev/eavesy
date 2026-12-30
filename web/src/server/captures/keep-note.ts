import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { pid } from '@/db/ids';
import * as capturesRepo from '@/db/repo/captures';
import { agentMemories, captures } from '@/db/schema';
import { createNote } from '@/server/captures/create-note';
import { NOTE_MAX_BYTES } from '@/server/captures/edit-note';
import { publishSync } from '@/server/drops-hub';
import { captureKey, deleteObject, getObject, putObject } from '@/server/r2';
import { projectAccess, readableCaptures } from '@/server/project-sharing';
import { guardUserQuota, refundUserQuota } from '@/server/rate-limit';

/** Eavesy's own assistant, as the one who saved a note. No connection's id looks like this. */
export const EAVESY = { id: 'eavesy', name: 'Eavesy' } as const;
const ATTEMPTS = 5;

export type KeepNoteResult = { ok: true; id: string; title: string; added: boolean } | { ok: false; error: string };

/**
 * What Eavesy's assistant writes down goes in one running note per title in a project (or in General):
 * added to the note an agent already keeps there, or the start of one. A note the user wrote is left alone.
 */
export async function keepNote(args: { userId: string; title: string; text: string; folderId: string | null }): Promise<KeepNoteResult> {
  const { userId, title, folderId } = args;
  const text = args.text.trim();
  const db = getDb();
  // Among other people a topic has one note too, whoever's agent began it, for someone who works there.
  const shares = (await projectAccess(db, userId, folderId))?.shares ?? false;
  const running = async () =>
    (
      await db
        .select()
        .from(captures)
        .where(
          and(
            shares ? readableCaptures(userId) : eq(captures.userId, userId),
            isNull(captures.deletedAt),
            eq(captures.kind, 'note'),
            eq(captures.captureMode, 'note'),
            isNotNull(captures.savedByConnectionId),
            sql`lower(${captures.title}) = lower(${title})`,
            folderId ? eq(captures.folderId, folderId) : isNull(captures.folderId),
            sql`not exists (select 1 from ${agentMemories} where ${agentMemories.captureId} = ${captures.id})`,
          ),
        )
        .orderBy(desc(captures.updatedAt))
        .limit(1)
    )[0];

  let note = await running();
  if (!note) {
    const made = await createNote({ userId, text, title, folderId, savedBy: EAVESY });
    if (made.ok) return { ok: true, id: made.id, title: made.title, added: false };
    return { ok: false, error: made.reason === 'quota' ? 'The daily limit for notes is reached.' : made.reason === 'too_large' ? 'That is too long for one note.' : 'The note could not be saved.' };
  }

  const chargedAt = Date.now();
  if (await guardUserQuota(userId, 'capture-sync', chargedAt)) return { ok: false, error: 'The daily limit for notes is reached.' };
  let pending: string | null = null;
  try {
    // Adding removes nothing, so a note that changed meanwhile is read again and added to.
    for (let attempt = 0; note && attempt < ATTEMPTS; attempt++) {
      const before: string | null = note.transcript ?? (await (await getObject(note.r2Key))?.text()) ?? null;
      if (before === null) break;
      const after = `${before.trimEnd()}\n\n${text}\n`;
      const body = new TextEncoder().encode(after);
      if (body.byteLength > NOTE_MAX_BYTES) {
        await refundUserQuota(userId, 'capture-sync', chargedAt);
        return { ok: false, error: 'That note is full. Start one with another title.' };
      }
      const r2Key = captureKey({ userId: note.userId, captureId: `${note.id}-${pid('v')}`, ext: 'md' });
      pending = r2Key;
      await putObject(r2Key, body, 'text/markdown');
      const saved = await capturesRepo.replaceNote(db, {
        captureId: note.id,
        userId: note.userId,
        text: after,
        bytes: body.byteLength,
        r2Key,
        ifR2Key: note.r2Key,
        change: { authorId: userId, agent: null, connection: EAVESY.name, action: 'added', text: text.replace(/\s+/g, ' ').slice(0, 200) },
      });
      if (saved !== null) {
        pending = null;
        await deleteObject(note.r2Key).catch((cause: unknown) => console.warn('[captures] replaced note object left behind', cause));
        await publishSync(note.userId, null);
        return { ok: true, id: note.id, title: note.title, added: true };
      }
      await deleteObject(r2Key);
      pending = null;
      note = await running();
    }
  } catch (error) {
    if (pending) await deleteObject(pending).catch(() => undefined);
    await refundUserQuota(userId, 'capture-sync', chargedAt);
    throw error;
  }
  await refundUserQuota(userId, 'capture-sync', chargedAt);
  return { ok: false, error: 'The note was being changed by others, so nothing was added. Try again.' };
}
