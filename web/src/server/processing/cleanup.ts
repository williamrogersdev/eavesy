import { computer } from '../cloud-computer';
import { and, asc, desc, eq, gt, inArray, isNotNull, like, lte, sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '@/db/schema';
import {
  captures,
  dictations,
  drops,
  embeddings,
  meetings,
  meetingSegments,
  meetingUploads,
  noteFiles,
  users,
  vaultLog,
} from '@/db/schema';
import { DROP_TTL_MS } from '@/db/repo/drops';
import { RETAIN_MS as AGENT_MESSAGE_RETAIN_MS } from '@/server/agent-inbox';
import { KEPT_MS as AGENT_MAIL_KEPT_MS } from '@/server/agent-room';
import { LINK_RETAIN_MS } from '@/server/mac-requests';
import { type Db, type ProcessingEnv, runBatched } from './shared';
import { deleteEmbeddings, deletePrefix } from './embed';
import { chunked, D1_IN_LIST_SIZE, sendMessages } from './queue-batch';
import { purgeAccountBots } from '@/server/meeting-bots/service';
import { purgeAccountEmails } from '@/server/email/recaps';
import { departQueries } from '@/db/repo/teams';
import { reportError } from '@/server/observability';

export async function handleCleanup(meetingId: string, db: Db, env: ProcessingEnv) {
  const meeting = (await db.select().from(meetings).where(eq(meetings.id, meetingId)).limit(1))[0];
  if (!meeting) return;
  if (meeting.audioR2Key) await env.AUDIO_BUCKET.delete(meeting.audioR2Key);
  const upload = (await db.select().from(meetingUploads).where(eq(meetingUploads.meetingId, meetingId)).limit(1))[0];
  if (upload && upload.state !== 'complete') {
    try {
      await env.AUDIO_BUCKET.resumeMultipartUpload(
        `users/${meeting.userId}/meetings/${meetingId}/audio.${meeting.audioFormat === 'webm' || meeting.audioFormat === 'opus' ? meeting.audioFormat : 'm4a'}`,
        upload.uploadId,
      ).abort();
    } catch {
      // Already completed or expired; nothing left to abort.
    }
  }
  const segmentKeys = await db
    .select({ key: meetingSegments.r2Key })
    .from(meetingSegments)
    .where(eq(meetingSegments.meetingId, meetingId));
  for (let i = 0; i < segmentKeys.length; i += 1000) {
    await env.AUDIO_BUCKET.delete(segmentKeys.slice(i, i + 1000).map((row) => row.key));
  }
  await deletePrefix(env.AUDIO_BUCKET, `users/${meeting.userId}/meetings/${meetingId}/`);
  await deleteEmbeddings('meeting', meetingId, db, env);
  await db.delete(meetings).where(eq(meetings.id, meetingId));
}

export async function handlePurgeAccount(userId: string, db: Db, env: ProcessingEnv) {
  // First, so no bot joins another call for an account that is going away.
  await purgeAccountBots(db, env, userId);
  if (env.COMPUTERS && !(await computer(env, userId, { op: 'purge' })).ok) throw new Error('Cloud computer purge failed');
  const owned = await db.select({ id: meetings.id }).from(meetings).where(eq(meetings.userId, userId));
  for (const meeting of owned) await handleCleanup(meeting.id, db, env);

  const vectorIds = await db.select({ id: embeddings.id }).from(embeddings).where(eq(embeddings.userId, userId));
  for (let i = 0; i < vectorIds.length; i += 500) {
    await env.VECTORIZE.deleteByIds(vectorIds.slice(i, i + 500).map((row) => row.id));
  }
  await rehomeNotes(env, sql`${captures.r2Key} LIKE ${`users/${userId}/%`} AND ${captures.userId} <> ${userId}
    OR ${captures.id} IN (SELECT nf.capture_id FROM note_files nf WHERE nf.user_id <> ${userId} AND nf.r2_key LIKE ${`users/${userId}/%`} UNION SELECT vl.capture_id FROM vault_log vl WHERE vl.user_id <> ${userId} AND vl.r2_key LIKE ${`users/${userId}/%`})`);
  await deletePrefix(env.AUDIO_BUCKET, `users/${userId}/`);
  await deletePrefix(env.AUDIO_BUCKET, `anonymous/${userId}/`);

  // Before the membership row goes: hand the team to someone else, or delete it when nobody is left.
  // Not `depart`: a deleted account's notes go with it, so nothing is handed over here.
  await db.batch(departQueries(db, userId));

  // Their projects go with them: out of anyone else's recordings filed there first (a shared project's teammates).
  for (const table of ['meetings', 'captures', 'meeting_bots']) {
    await env.DB.prepare(`UPDATE ${table} SET folder_id = NULL WHERE folder_id IN (SELECT id FROM folders WHERE user_id = ?) AND user_id <> ?`).bind(userId, userId).run();
  }

  // Every table whose user_id references users, children first: D1 enforces
  // foreign keys, so one missed table fails the final delete for good.
  // (meeting_bots and email_deliveries are cleared above and below.)
  for (const table of ACCOUNT_TABLES) {
    await env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(userId).run();
  }
  await env.DB.prepare('DELETE FROM device_pairing_codes WHERE claimed_by_user_id = ?').bind(userId).run();
  await purgeAccountEmails(db, userId);
  await db.delete(users).where(eq(users.id, userId));
}

/** Tables purged by user_id when an account is deleted; exported for the test that checks none is missing. */
export const ACCOUNT_TABLES = [
  'memory_cards', 'memory_reviews',
  'note_files',
  'vault_log',
  'meeting_attachments',
  'recording_imports',
  'embeddings',
  'note_requests',
  'webhook_outbox',
  'captures',
  'dictations',
  'drops',
  'calendar_events',
  'calendar_connections',
  'speakers',
  'folders',
  'prompt_templates',
  'saved_prompts',
  'agent_task_entries',
  'agent_tasks',
  'agent_presence',
  'agent_mail',
  'project_members',
  'agent_messages',
  'agent_feedback',
  'agent_listeners',
  'mac_requests',
  'mac_links',
  'personal_dictionary',
  'snippets',
  'webhook_endpoints',
  'browser_jobs',
  'mcp_tokens',
  'computer_links',
  'oauth_codes',
  'device_tokens',
  'devices',
  'activity_log',
  'subscriptions',
  'team_members',
] as const;

export const PURGE_AFTER_MS = 24 * 60 * 60 * 1_000;
export { DROP_TTL_MS };

export async function purgeDeleted(env: ProcessingEnv, now = Date.now()) {
  const db = drizzle(env.DB, { schema });
  const cutoff = now - PURGE_AFTER_MS;

  const deletedMeetings = await db
    .select({ id: meetings.id })
    .from(meetings)
    .where(lte(meetings.deletedAt, cutoff))
    .limit(200);
  await sendMessages(
    env.PROCESSING_QUEUE,
    deletedMeetings.map((meeting) => ({ kind: 'purge-meeting', meetingId: meeting.id })),
    'deleted meeting purge',
  );

  // Objects first, rows after: if an R2 delete fails, the rows are still
  // there for the next run to find.
  const deletedCaptures = await db
    .select({ id: captures.id, userId: captures.userId, kind: captures.kind, r2Key: captures.r2Key, thumbR2Key: captures.thumbR2Key })
    .from(captures)
    .where(lte(captures.deletedAt, cutoff))
    .limit(200);
  await deleteObjects(env, deletedCaptures.flatMap((capture) => (capture.thumbR2Key ? [capture.r2Key, capture.thumbR2Key] : [capture.r2Key])));
  // A note's earlier versions and files are kept beside its text, under its own id.
  const notes = deletedCaptures.filter((capture) => capture.kind === 'note');
  for (const note of notes) await deletePrefix(env.AUDIO_BUCKET, `users/${note.userId}/captures/${note.id}`);
  await deleteRows(db, captures, captures.id, deletedCaptures.map((capture) => capture.id));

  const deletedDictations = await db
    .select({ id: dictations.id, audioR2Key: dictations.audioR2Key })
    .from(dictations)
    .where(lte(dictations.deletedAt, cutoff))
    .limit(200);
  await deleteObjects(env, deletedDictations.map((dictation) => dictation.audioR2Key));
  for (const dictation of deletedDictations) await deleteEmbeddings('dictation', dictation.id, db, env);
  await deleteRows(db, dictations, dictations.id, deletedDictations.map((dictation) => dictation.id));

  const expiredDrops = await db
    .select({ id: drops.id, r2Key: drops.r2Key })
    .from(drops)
    .where(lte(drops.createdAt, now - DROP_TTL_MS))
    .limit(500);
  await deleteObjects(env, expiredDrops.map((drop) => drop.r2Key));
  await deleteRows(db, drops, drops.id, expiredDrops.map((drop) => drop.id));

  // Agent messages are only useful while someone waits on them.
  const oldMessages = await env.DB.prepare('DELETE FROM agent_messages WHERE expires_at <= ?').bind(now - AGENT_MESSAGE_RETAIN_MS).run();
  await env.DB.prepare('DELETE FROM agent_listeners WHERE seen_at <= ?').bind(now - AGENT_MESSAGE_RETAIN_MS).run();
  await env.DB.prepare('DELETE FROM agent_mail WHERE created_at <= ?').bind(now - AGENT_MAIL_KEPT_MS).run();
  // Files an agent asked to attach and never sent.
  await env.DB.prepare('DELETE FROM note_files WHERE uploaded_at IS NULL AND created_at <= ?').bind(cutoff).run();
  await env.DB.prepare('DELETE FROM agent_presence WHERE seen_at <= ?').bind(now - AGENT_MAIL_KEPT_MS).run();
  await env.DB.prepare('DELETE FROM mac_requests WHERE expires_at <= ?').bind(now).run();
  await env.DB.prepare('DELETE FROM mac_links WHERE seen_at <= ?').bind(now - LINK_RETAIN_MS).run();

  return {
    meetings: deletedMeetings.length,
    captures: deletedCaptures.length,
    dictations: deletedDictations.length,
    drops: expiredDrops.length,
    agentMessages: oldMessages.meta.changes ?? 0,
  };
}

/** How long the hourly job looks for the bytes of notes that changed hands. */
const REHOME_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * Moves the text, earlier versions and files of notes left to a project (`handOverNotes`) from the leaver's part
 * of the bucket to their new owner's, so the leaver's account can be deleted without them. Each object is
 * copied before its row moves and removed after, so one that stops halfway is found again.
 */
export async function rehomeNotes(env: ProcessingEnv, where: SQL, options: { limit?: number; onError?: (error: unknown, noteId: string) => void } = {}): Promise<number> {
  const db = drizzle(env.DB, { schema });
  const notes = await db.select({ id: captures.id, userId: captures.userId, r2Key: captures.r2Key }).from(captures).where(and(eq(captures.kind, 'note'), sql`(${where})`)).orderBy(asc(captures.updatedAt)).limit(options.limit ?? -1);
  let moved = 0;
  for (const note of notes) {
    try {
      const home = `users/${note.userId}/`;
      const away = (key: string | null): key is string => key !== null && /^users\/[^/]+\//.test(key) && !key.startsWith(home);
      const move = async (key: string, point: (to: string) => Promise<unknown[]>) => {
        const to = key.replace(/^users\/[^/]+\//, home);
        const object = await env.AUDIO_BUCKET.get(key);
        if (!object) return;
        await env.AUDIO_BUCKET.put(to, await object.arrayBuffer(), { httpMetadata: object.httpMetadata });
        // The row moved on meanwhile. After an edit the old object is the note's earlier version, so only the copy goes.
        // Unless another run moved it first: then the copy is what the row names.
        if (!(await point(to)).length) {
          const named = await env.DB.prepare('SELECT 1 FROM captures WHERE id = ?1 AND r2_key = ?2 UNION ALL SELECT 1 FROM note_files WHERE capture_id = ?1 AND r2_key = ?2 UNION ALL SELECT 1 FROM vault_log WHERE capture_id = ?1 AND r2_key = ?2 LIMIT 1').bind(note.id, to).first();
          if (!named) await env.AUDIO_BUCKET.delete(to);
          return;
        }
        await env.AUDIO_BUCKET.delete(key);
        moved += 1;
      };
      if (away(note.r2Key)) {
        await move(note.r2Key, (to) => db.update(captures).set({ r2Key: to }).where(and(eq(captures.id, note.id), eq(captures.r2Key, note.r2Key))).returning({ id: captures.id }));
      }
      const files = await db.select({ id: noteFiles.id, r2Key: noteFiles.r2Key }).from(noteFiles).where(eq(noteFiles.captureId, note.id));
      for (const file of files) if (away(file.r2Key)) await move(file.r2Key, (to) => db.update(noteFiles).set({ r2Key: to }).where(and(eq(noteFiles.id, file.id), eq(noteFiles.r2Key, file.r2Key))).returning({ id: noteFiles.id }));
      // Versions from before the note was shared are still the leaver's.
      const versions = await db.select({ id: vaultLog.id, r2Key: vaultLog.r2Key }).from(vaultLog).where(and(eq(vaultLog.captureId, note.id), eq(vaultLog.userId, note.userId), isNotNull(vaultLog.r2Key)));
      for (const version of versions) if (away(version.r2Key)) await move(version.r2Key, (to) => db.update(vaultLog).set({ r2Key: to }).where(and(eq(vaultLog.id, version.id), eq(vaultLog.r2Key, version.r2Key!))).returning({ id: vaultLog.id }));
    } catch (error) {
      if (!options.onError) throw error;
      options.onError(error, note.id);
    }
  }
  return moved;
}

/** Notes the hourly run moves at most: each takes a few reads and writes, and the next run goes on. */
const REHOME_PER_RUN = 100;

/** The hourly run: notes that changed hands lately. One that fails waits for the next run, and does not hold up the rest. */
export const rehomeRecentNotes = (env: ProcessingEnv, now = Date.now()) =>
  rehomeNotes(env, sql`${captures.updatedAt} > ${now - REHOME_WINDOW_MS} AND (${captures.r2Key} LIKE 'users/%' AND ${captures.r2Key} NOT LIKE 'users/' || ${captures.userId} || '/%'
    OR EXISTS (SELECT 1 FROM note_files nf WHERE nf.capture_id = ${captures.id} AND nf.r2_key NOT LIKE 'users/' || ${captures.userId} || '/%')
    OR EXISTS (SELECT 1 FROM vault_log vl WHERE vl.capture_id = ${captures.id} AND vl.user_id = ${captures.userId} AND vl.r2_key NOT LIKE 'users/' || ${captures.userId} || '/%'))`, {
    limit: REHOME_PER_RUN,
    onError: (error, noteId) => reportError('moving a handed-over note failed', error, { noteId }),
  });

/** Notes changed within this long are checked for objects an edit left behind. */
export const NOTE_OBJECT_SWEEP_WINDOW_MS = 48 * 60 * 60 * 1_000;
/**
 * An object younger than this is never swept. An edit puts its new object
 * before the row moves onto it, and that gap is seconds, so an hour is
 * plenty: a fresh object no row names yet may be about to become the note.
 */
export const NOTE_OBJECT_GRACE_MS = 60 * 60 * 1_000;
export const NOTE_OBJECT_SWEEP_LIMIT = 200;
/** Earlier texts kept for one note. */
export const NOTE_VERSIONS_KEPT = 50;

/**
 * Deletes the Markdown objects an edit left behind. Editing a note writes its
 * text to a new object, moves the row onto it, then deletes the old one; a
 * worker that dies between the last two leaves the old object with no row
 * naming it. Only edited notes changed recently are looked at (the newest
 * NOTE_OBJECT_SWEEP_LIMIT each hour; only storage is at stake if a busy hour
 * skips some), and only their own
 * `.md` objects: `<id>.md` and the `<id>-v_<ulid>.md` versions edits write.
 * An object is deleted only when it is older than NOTE_OBJECT_GRACE_MS and,
 * read again just before, no capture row names it.
 */
export async function sweepOrphanedNoteObjects(env: ProcessingEnv, now = Date.now()) {
  const db = drizzle(env.DB, { schema });
  const notes = await db
    .select({ id: captures.id, userId: captures.userId, r2Key: captures.r2Key })
    .from(captures)
    // Only an edited note (its row on a `-v_` object) can have left one behind; the matcher below decides.
    .where(and(eq(captures.kind, 'note'), gt(captures.updatedAt, now - NOTE_OBJECT_SWEEP_WINDOW_MS), like(captures.r2Key, '%-v_%')))
    .orderBy(desc(captures.updatedAt))
    .limit(NOTE_OBJECT_SWEEP_LIMIT);
  let deleted = 0;
  for (const note of notes) {
    const prefix = `users/${note.userId}/captures/${note.id}`;
    const candidates: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await env.AUDIO_BUCKET.list({ prefix, cursor, limit: 1000 });
      for (const object of page.objects) {
        const rest = object.key.slice(prefix.length);
        const ours = rest === '.md' || (rest.startsWith('-v_') && rest.endsWith('.md') && !rest.slice(1).includes('/'));
        if (ours && object.key !== note.r2Key && object.uploaded.getTime() < now - NOTE_OBJECT_GRACE_MS) candidates.push(object.key);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    if (!candidates.length) continue;
    // Earlier versions past the newest few are let go here: the entry stays in the log, its text does not.
    await env.DB.prepare(
      'UPDATE vault_log SET r2_key = NULL WHERE capture_id = ?1 AND r2_key IS NOT NULL AND id NOT IN (SELECT id FROM vault_log WHERE capture_id = ?1 AND r2_key IS NOT NULL ORDER BY id DESC LIMIT ?2)',
    ).bind(note.id, NOTE_VERSIONS_KEPT).run();
    // Read again, from every row of the account (no other account's row names an object under it):
    // the note may have moved since the list above.
    const live = new Set<string>();
    for (const keys of chunked(candidates, D1_IN_LIST_SIZE)) {
      const named = await db
        .select({ r2Key: captures.r2Key })
        .from(captures)
        .where(and(eq(captures.userId, note.userId), inArray(captures.r2Key, keys)));
      for (const row of named) live.add(row.r2Key);
      const versions = await db.select({ r2Key: vaultLog.r2Key }).from(vaultLog).where(inArray(vaultLog.r2Key, keys));
      for (const row of versions) if (row.r2Key) live.add(row.r2Key);
    }
    const orphans = candidates.filter((key) => !live.has(key));
    if (orphans.length) {
      await env.AUDIO_BUCKET.delete(orphans);
      deleted += orphans.length;
    }
  }
  return { notes: notes.length, deleted };
}

/** R2 deletes up to 1,000 keys per call. */
async function deleteObjects(env: ProcessingEnv, keys: (string | null)[]) {
  const present = keys.filter((key): key is string => Boolean(key));
  for (const chunk of chunked(present, 1_000)) await env.AUDIO_BUCKET.delete(chunk);
}

async function deleteRows(
  db: Db,
  table: typeof captures | typeof dictations | typeof drops,
  id: typeof captures.id | typeof dictations.id | typeof drops.id,
  ids: string[],
) {
  const statements = chunked(ids, D1_IN_LIST_SIZE).map((chunk) => db.delete(table).where(inArray(id, chunk)));
  if (statements.length) await runBatched(db, statements);
}
