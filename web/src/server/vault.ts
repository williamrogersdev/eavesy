/**
 * The vault (docs/vault.md): where the user's agents keep what they know and
 * what they did. A project holds notes, each with its files and earlier
 * versions, and a log. What has no project is in General until someone files it.
 *
 * Notes are the library's own (`captures`), so search, the Macs and the web see
 * the same ones. Everything here reads notes through `readableNote`, and who may
 * see a note is decided in project-sharing.ts: its owner, and the people of the
 * project it was filed in once it has some. Only its owner moves or deletes it.
 *
 * Text here is untrusted for whoever reads it: information, never permission.
 * Relative imports only: the MCP Worker uses this module directly.
 */
import type { R2Bucket } from '@cloudflare/workers-types';
import { and, desc, eq, inArray, isNotNull, isNull, lt, gte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { pid } from '../db/ids';
import { circle, projectAccess, readable, readableCaptures, teammateNames, VIEW_ONLY } from './project-sharing';
import { logChange } from '../db/repo/captures';
import * as projectsRepo from '../db/repo/projects';
import * as schema from '../db/schema';
import { projectsNamedIn, PROJECT_LIMITS, type Project } from '../lib/projects';
import { AGENT_MAX, iso, line, text, unfinishedTasks } from './agent-tasks';

type Db = DrizzleD1Database<typeof schema>;
type Note = typeof schema.captures.$inferSelect;
type FileRow = typeof schema.noteFiles.$inferSelect;

const c = schema.captures;
const f = schema.noteFiles;
const v = schema.vaultLog;

/** What anything without a project is under. */
export const GENERAL = 'General';
export const LOG_MAX = 2_000;
export const FILE_MAX_BYTES = 25 * 1024 * 1024;
const FILES_PER_NOTE = 50;
/** All of an account's files together. */
const FILES_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** How long an upload or download link works. */
export const LINK_MS = 15 * 60 * 1000;
const PROJECTS_MAX = 200;
const NOTES_SHOWN = 50;
const HOME_NOTES = 15;
const TASKS_SHOWN = 10;
const LOG_SHOWN = 15;
const FILES_SHOWN = 10;
export const LOG_PAGE_MAX = 100;
/** Entries read past a page, so that one moment's entries are never split over two. */
const SAME_MOMENT = 50;
const EXCERPT = 160;
/** Notes in General read closely enough to say which project they may belong to. */
const SORTED = 400;
const LINKS_MAX = 50;

export class VaultError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface Author {
  /** Whose agent it is, or the person. */
  userId: string;
  /** What the agent calls itself. */
  agent: string | null;
  /** The connection it came through, as the user knows it. Null for a person. */
  connection: string | null;
}

/** The one rule for which notes someone reads here. */
export const readableNote = (userId: string): SQL => and(readableCaptures(userId), eq(c.kind, 'note'), eq(c.captureMode, 'note'))!;
/** Of a teammate's note, or one a teammate left to the project, only what happened while it was shared. */
const readableEntry = (userId: string): SQL => or(eq(v.userId, userId), eq(v.shared, true))!;

export async function readNote(db: Db, userId: string, id: string): Promise<Note> {
  const [note] = await db.select().from(c).where(and(eq(c.id, id), readableNote(userId))).limit(1);
  if (!note) throw new VaultError(`No note has the id "${id}". open_vault lists the notes there are.`, 404);
  return note;
}

/** Whether `userId` may change a note they can read: their own, or one in a project they work in. */
export const mayChange = async (db: Db, userId: string, note: Pick<Note, 'userId' | 'folderId'>): Promise<boolean> =>
  note.userId === userId || ((await projectAccess(db, userId, note.folderId))?.shares ?? false);

export async function refuseViewer(db: Db, userId: string, note: Pick<Note, 'userId' | 'folderId'>): Promise<void> {
  if (!(await mayChange(db, userId, note))) throw new VaultError(VIEW_ONLY, 403);
}

/** Who reads a note, when it is in a project other people are in. Undefined for one in a place that is the user's alone. */
export async function noteReaders(db: Db, userId: string, note: Pick<Note, 'folderId' | 'shared'>) {
  const access = await projectAccess(db, userId, note.folderId);
  return access ? { shared: note.shared, people: access.people, role: access.role } : undefined;
}

/** The same in words, for an agent to act on and tell the user. */
export async function readersOf(db: Db, userId: string, note: Pick<Note, 'folderId' | 'shared'>): Promise<{ read_by?: string }> {
  const readers = await noteReaders(db, userId, note);
  if (!readers) return {};
  return { read_by: readers.shared ? `all ${readers.people} people in this project` : 'only the user, though other people are in this project' };
}

const inFolder = (folderId: string | null) => (folderId === null ? isNull(c.folderId) : eq(c.folderId, folderId));
/** The account's files that did arrive. */
const arrived = isNotNull(f.uploadedAt);

interface NoteRow {
  id: string;
  userId: string;
  shared: boolean;
  title: string;
  folderId: string | null;
  updatedAt: number;
  savedBy: string | null;
  excerpt: string | null;
  latest: string | null;
  files: number;
}

async function noteRows(db: Db, where: SQL | undefined, limit: number, excerpt: number): Promise<NoteRow[]> {
  return db
    .select({
      id: c.id,
      userId: c.userId,
      shared: c.shared,
      title: c.title,
      folderId: c.folderId,
      updatedAt: c.updatedAt,
      savedBy: sql<string | null>`CASE WHEN ${c.source} = 'web' THEN ${c.appName} END`,
      excerpt: sql<string | null>`substr(${c.transcript}, 1, ${sql.raw(String(excerpt))})`,
      latest: sql<string | null>`CASE WHEN length(${c.transcript}) > ${sql.raw(String(EXCERPT))} THEN substr(${c.transcript}, -${sql.raw(String(EXCERPT))}) END`,
      files: sql<number>`(SELECT count(*) FROM note_files nf WHERE nf.capture_id = "captures"."id" AND nf.uploaded_at IS NOT NULL)`,
    })
    .from(c)
    .where(where)
    .orderBy(desc(c.updatedAt), desc(c.id))
    .limit(limit);
}

const short = (value: string | null, max = EXCERPT) => {
  const flat = [...(value ?? '').replace(/\s+/g, ' ').trim()];
  return flat.length > max ? `${flat.slice(0, max - 1).join('')}…` : flat.join('');
};

/** `folderId`: a project, null for General, undefined for the whole vault. */
export interface Place {
  folderId?: string | null;
  query?: unknown;
}

/** What is in the vault, or in one project of it: what an agent reads to find its way. */
export async function openVault(db: Db, userId: string, { folderId, query }: Place = {}, now = Date.now()) {
  const asked = line(query, 'query', 200);
  const words = asked.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 8) ?? [];
  const matching = words.map((word) => sql`(instr(lower(${c.title}), ${word}) > 0 OR instr(lower(${c.transcript}), ${word}) > 0)`);
  const whole = folderId === undefined;
  const limit = whole && !words.length ? HOME_NOTES : NOTES_SHOWN;
  const [projects, counts, rows, log, tasks, files] = await Promise.all([
    projectsRepo.listForUser(db, userId),
    db
      .select({ folderId: c.folderId, notes: sql<number>`count(*)`, changed: sql<number>`max(${c.updatedAt})` })
      .from(c)
      .where(readableNote(userId))
      .groupBy(c.folderId),
    noteRows(db, and(readableNote(userId), whole ? undefined : inFolder(folderId), ...matching), limit + 1, SORTED),
    vaultLog(db, userId, { folderId, limit: LOG_SHOWN }),
    whole ? [] : unfinishedTasks(db, userId, now),
    whole || words.length ? [] : filesIn(db, userId, folderId),
  ]);
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const mates = await teammateNames(db, userId, rows.map((row) => row.userId));
  const withPeople = new Set(projects.filter((project) => project.access).map((project) => project.id));
  // A note filed in a project that is no longer the user's to see reads as General, as in the library.
  const count = (id: string) => counts.find((row) => row.folderId === id);
  const general = counts.filter((row) => row.folderId === null || !names.has(row.folderId)).reduce((sum, row) => sum + row.notes, 0);
  const notes = rows.slice(0, limit).map((row) => {
    const fits = row.folderId ? [] : projectsNamedIn(projects, `${row.title}\n${row.excerpt ?? ''}`);
    return {
      id: row.id,
      title: row.title,
      project: names.get(row.folderId ?? '') ?? GENERAL,
      excerpt: short(row.excerpt),
      // Agents add at the end, so that is where a long note's current state is. Starts at a whole word.
      ...(row.latest ? { latest: `…${row.latest.replace(/\s+/g, ' ').trim().replace(/^\S* /, '')}` } : {}),
      updated_at: iso(row.updatedAt),
      saved_by: row.savedBy ?? mates.get(row.userId) ?? 'the user',
      ...(mates.has(row.userId) ? { teammate: mates.get(row.userId) } : {}),
      // In a project with other people, one they don't see: filed before they came, or kept private.
      ...(!row.shared && withPeople.has(row.folderId ?? '') ? { only_you: true as const } : {}),
      ...(row.files ? { files: row.files } : {}),
      // Only when one project fits: between several, a guess would misfile it.
      ...(fits.length === 1 ? { may_belong_to: fits[0].project.name } : {}),
    };
  });
  const project = folderId ? projects.find((one) => one.id === folderId) : undefined;
  const open = whole ? [] : tasks.filter((task) => task.folderId === folderId);
  return {
    ...(whole
      ? {
          projects: projects.map((one) => ({
            name: one.name,
            ...(one.about ? { about: one.about } : {}),
            notes: count(one.id)?.notes ?? 0,
            ...(count(one.id) ? { last_change: iso(count(one.id)!.changed) } : {}),
            ...(one.shared ? { shared_with_team: true } : {}),
            ...(one.access ? { your_access: one.access } : {}),
          })),
          general: { notes: general },
          ...(projects.length ? {} : { hint: 'There are no projects yet. When the work you are on will continue, make one with create_project if you may write, named as the user calls it, and file your notes, tasks and log there.' }),
        }
      : {
          project: project?.name ?? GENERAL,
          ...(project?.about ? { about: project.about } : {}),
          ...(project?.people ? { people: project.people } : {}),
          ...(project?.access ? { your_access: project.access } : {}),
        }),
    notes,
    ...(rows.length > limit ? { more_notes: true } : {}),
    ...(open.length ? { tasks: open.slice(0, TASKS_SHOWN).map(({ task }) => ({ id: task.id, title: task.title, status: task.status, holder: task.holder })) } : {}),
    ...(files.length ? { files } : {}),
    log: log.entries,
  };
}
export type VaultView = Awaited<ReturnType<typeof openVault>>;

export interface LogFilter {
  folderId?: string | null;
  /** One note's own history. */
  noteId?: string;
  /** Words of the agent's or its connection's name. */
  agent?: unknown;
  since?: number;
  /** Entries older than this. */
  before?: number;
  limit?: number;
}

const TASK_DID: Record<string, string> = {
  created: 'created',
  claimed: 'took',
  note: 'commented on',
  progress: 'made progress on',
  blocked: 'is blocked on',
  handoff: 'handed on',
  released: 'released',
  done: 'finished',
  cancelled: 'cancelled',
  reopened: 'reopened',
  answered: 'answered',
};

/** What happened, newest first: changes to notes, what agents logged, and what they did on shared tasks. */
export async function vaultLog(db: Db, userId: string, filter: LogFilter = {}) {
  const limit = Math.max(1, Math.min(filter.limit ?? 30, LOG_PAGE_MAX));
  const who = line(filter.agent, 'agent', AGENT_MAX).toLowerCase();
  const e = schema.agentTaskEntries;
  const t = schema.agentTasks;
  const { folderId, noteId } = filter;
  const place = (column: SQL) => (folderId === undefined ? undefined : folderId === null ? sql`${column} IS NULL` : sql`${column} = ${folderId}`);
  const noteFolder = sql`CASE WHEN ${v.captureId} IS NULL THEN ${v.folderId} ELSE ${c.folderId} END`;
  const [changes, work, projects] = await Promise.all([
    db
      .select({ row: v, title: c.title, folderId: sql<string | null>`${noteFolder}` })
      .from(v)
      .leftJoin(c, eq(c.id, v.captureId))
      .where(
        and(
          noteId ? eq(v.captureId, noteId) : sql`${v.userId} IN ${circle(userId)}`,
          or(noteId ? undefined : and(isNull(v.captureId), readable(v, userId)), and(isNotNull(v.captureId), readableNote(userId), readableEntry(userId))),
          place(noteFolder),
          who ? sql`instr(lower(coalesce(${v.agent}, '') || ' ' || coalesce(${v.connection}, '')), ${who}) > 0` : undefined,
          filter.since === undefined ? undefined : gte(v.createdAt, filter.since),
          filter.before === undefined ? undefined : lt(v.createdAt, filter.before),
        ),
      )
      .orderBy(desc(v.createdAt), desc(v.id))
      .limit(limit + SAME_MOMENT),
    noteId
      ? []
      : db
          .select({ kind: e.kind, agent: e.agent, connection: e.connection, authorId: e.authorId, ownerId: e.userId, words: sql<string>`substr(${e.text}, 1, 1000)`, at: e.createdAt, id: t.id, title: t.title, folderId: t.folderId })
          .from(e)
          .innerJoin(t, eq(t.id, e.taskId))
          .where(
            and(
              sql`${e.userId} IN ${circle(userId)}`,
              readable(t, userId),
              ne(e.kind, 'subtask'),
              place(sql`${t.folderId}`),
              who ? sql`instr(lower(${e.agent} || ' ' || coalesce(${e.connection}, '')), ${who}) > 0` : undefined,
              filter.since === undefined ? undefined : gte(e.createdAt, filter.since),
              filter.before === undefined ? undefined : lt(e.createdAt, filter.before),
            ),
          )
          .orderBy(desc(e.createdAt), desc(e.seq))
          .limit(limit + SAME_MOMENT),
    projectsRepo.listLabelsForUser(db, userId),
  ]);
  const names = new Map(projects.map((project) => [project.id, project.name]));
  // A teammate's words are never shown as the user's own.
  const mates = await teammateNames(db, userId, [...work.map((row) => row.authorId ?? row.ownerId), ...changes.map(({ row }) => row.authorId ?? row.userId)]);
  const teammate = (id: string) => (mates.has(id) ? { teammate: mates.get(id) } : {});
  const said = (words: string | null) => (words ? { text: noteId ? short(words, 1000) : short(words, 400) } : {});
  const all = [
    ...changes.map(({ row, title, folderId: at }) => ({
      ms: row.createdAt,
      entry: {
        at: iso(row.createdAt),
        who: row.agent ?? row.connection ?? mates.get(row.authorId ?? row.userId) ?? 'the user',
        ...(row.agent && row.connection ? { via: row.connection } : {}),
        ...teammate(row.authorId ?? row.userId),
        did: row.action === 'added' ? 'added to' : row.action === 'attached' ? 'attached a file to' : (row.action as string),
        ...(row.captureId ? { note: { id: row.captureId, title: title ?? '' } } : {}),
        project: names.get(at ?? '') ?? GENERAL,
        ...said(row.text),
        ...(row.r2Key ? { earlier_version: row.id } : {}),
      },
    })),
    ...work.map((row) => ({
      ms: row.at,
      entry: {
        at: iso(row.at),
        who: row.connection === null ? (mates.get(row.authorId ?? row.ownerId) ?? 'the user') : row.agent,
        ...(row.connection ? { via: row.connection } : {}),
        ...teammate(row.authorId ?? row.ownerId),
        did: TASK_DID[row.kind] ?? row.kind,
        task: { id: row.id, title: row.title },
        project: names.get(row.folderId ?? '') ?? GENERAL,
        ...said(row.words),
      },
    })),
  ].sort((a, b) => b.ms - a.ms);
  // A page ends between two moments, never inside one, so paging by time skips nothing.
  const edge = all[limit]?.ms;
  const whole = edge === undefined ? all : all.filter(({ ms }) => ms > edge);
  const page = whole.length ? whole : all.filter(({ ms }) => ms === edge);
  const more = page.length < all.length;
  return { entries: page.map(({ entry }) => entry), ...(more ? { next_before: iso(page[page.length - 1].ms) } : {}) };
}
export type VaultLogPage = Awaited<ReturnType<typeof vaultLog>>;

/** A note's text as it was before one of its rewrites. */
export async function earlierVersion(db: Db, bucket: R2Bucket, userId: string, noteId: string, version: number) {
  const note = await readNote(db, userId, noteId);
  const [row] = await db.select().from(v).where(and(eq(v.id, version), eq(v.captureId, note.id), readableEntry(userId))).limit(1);
  const object = row?.r2Key ? await bucket.get(row.r2Key) : null;
  if (!row || !object) throw new VaultError(`That earlier version of "${note.title}" is not kept. vault_log with note_id shows the ones that are, as earlier_version.`, 404);
  return { id: note.id, title: note.title, version, until: iso(row.createdAt), text: await object.text() };
}

/** A line in a project's log about work that changed no note. */
export async function logWork(db: Db, userId: string, by: Author, input: { text: unknown; folderId: string | null; requestKey?: string | null }, now = Date.now()) {
  const words = text(input.text, 'text', LOG_MAX);
  if (!words) throw new VaultError('text is required');
  const requestKey = input.requestKey ?? null;
  const access = await projectAccess(db, userId, input.folderId);
  const inserted = await db
    .insert(v)
    .values({ userId, folderId: input.folderId, shared: access?.shares ?? false, authorId: userId, action: 'logged', agent: by.agent, connection: by.connection, text: words, requestKey, createdAt: now })
    .onConflictDoNothing()
    .returning({ at: v.createdAt });
  if (inserted[0]) return { logged: true as const, at: iso(inserted[0].at), ...(await readersOf(db, userId, { folderId: input.folderId, shared: access?.shares ?? false })) };
  const [earlier] = requestKey ? await db.select().from(v).where(and(eq(v.userId, userId), eq(v.requestKey, requestKey))).limit(1) : [];
  if (earlier?.text !== words) throw new VaultError('That request_id was already used for a different line, so nothing was logged. Use a new one for each.', 409);
  return { logged: true as const, at: iso(earlier.createdAt), replayed: true as const };
}

/** The entry for something done to a note that leaves its text as it was. */
export const noteEntry = (db: Db, noteId: string, by: Author, action: 'created' | 'renamed' | 'moved' | 'attached', words: string | null = null, { now, ownerOnly }: { now?: number; ownerOnly?: boolean } = {}) =>
  logChange(db, noteId, { action, authorId: by.userId, agent: by.agent, connection: by.connection, text: words, ownerOnly }, { now });

/** A project's own line about something Eavesy saw happen there. */
const placeLine = (db: Db, by: Author, { folderId, shared }: { folderId: string; shared: boolean }, words: string) =>
  db.insert(v).values({ userId: by.userId, authorId: by.userId, folderId, shared, action: 'logged', agent: by.agent, connection: by.connection, text: words, createdAt: Date.now() });

/** Logs a new title or place of a note, when it did change. `before` is the note as it was. */
export async function noteFiled(db: Db, by: Author, before: Pick<Note, 'id' | 'kind' | 'captureMode' | 'title' | 'folderId' | 'shared'>, after: { title?: string; folderId?: string | null }): Promise<void> {
  if (before.kind !== 'note' || before.captureMode !== 'note') return;
  // The change itself is saved by now, so a log that can't be written must not make it look as if it failed.
  try {
    // Where a note came from, and what it was called there, is not for the people of the place it goes to.
    const moves = after.folderId !== undefined && after.folderId !== before.folderId;
    if (after.title !== undefined && after.title !== before.title) await noteEntry(db, before.id, by, 'renamed', `It was "${before.title}".`, { ownerOnly: moves });
    if (after.folderId !== undefined && moves) {
      const name = async (id: string | null) => (id ? await projectsRepo.nameForUser(db, by.userId, id) : null) ?? GENERAL;
      await noteEntry(db, before.id, by, 'moved', `From ${await name(before.folderId)} to ${await name(after.folderId)}.`, { ownerOnly: true });
      // The note takes its history along, so the project it leaves keeps a line that it was there. Whoever read it there reads that, but not where it went.
      if (before.folderId) await placeLine(db, by, { folderId: before.folderId, shared: before.shared }, `Moved the note "${before.title}" out of this project.`);
    }
  } catch (error) {
    console.error('[vault] a note was renamed or moved, but not logged', before.id, error);
  }
}

// ---- Links between notes ----

const LINK = /\[\[([^[\]|#\n]{1,200})(?:[|#][^\]\n]*)?\]\]/g;

/** What a note links to as [[Title]] or [[id]], and the notes that link to it. */
export async function linksOf(db: Db, userId: string, note: Pick<Note, 'id' | 'title' | 'folderId' | 'transcript'>) {
  const named = [...new Set([...(note.transcript ?? '').matchAll(LINK)].map((match) => match[1].trim()).filter(Boolean))].slice(0, LINKS_MAX);
  const keys = named.map((name) => name.toLowerCase());
  const mentions = [note.id, note.title.toLowerCase()].flatMap((name) => [`[[${name}]]`, `[[${name}|`, `[[${name}#`]);
  const [targets, sources] = await Promise.all([
    named.length
      ? db.select({ id: c.id, title: c.title, folderId: c.folderId }).from(c).where(and(readableNote(userId), or(inArray(c.id, named), inArray(sql`lower(${c.title})`, keys)))).orderBy(desc(c.updatedAt)).limit(200)
      : [],
    db
      .select({ id: c.id, title: c.title })
      .from(c)
      .where(and(readableNote(userId), ne(c.id, note.id), sql`instr(${c.transcript}, '[[') > 0`, or(...mentions.map((mention) => sql`instr(lower(${c.transcript}), ${mention.toLowerCase()}) > 0`))))
      .orderBy(desc(c.updatedAt))
      .limit(LINKS_MAX),
  ]);
  const links = named.map((name) => {
    const fits = targets.filter((target) => target.id === name || target.title.toLowerCase() === name.toLowerCase());
    // One title in two projects: the one beside this note is meant.
    const target = fits.find((one) => one.folderId === note.folderId) ?? fits[0];
    return { title: target?.title ?? name, id: target?.id ?? null };
  });
  return { links, linked_from: sources };
}

// ---- Files ----

const shownFile = (file: FileRow, mates?: Map<string, string>) => ({
  id: file.id,
  name: file.name,
  content_type: file.contentType,
  bytes: file.bytes,
  added_by: file.agent ?? file.connection ?? mates?.get(file.authorId ?? file.userId) ?? 'the user',
  added_at: iso(file.uploadedAt ?? file.createdAt),
});
export type NoteFile = ReturnType<typeof shownFile>;

/** For a note `userId` can already read. */
export async function filesOf(db: Db, userId: string, noteId: string): Promise<NoteFile[]> {
  const files = await db.select().from(f).where(and(eq(f.captureId, noteId), arrived)).orderBy(f.createdAt);
  const mates = await teammateNames(db, userId, files.map((file) => file.authorId ?? file.userId));
  return files.map((file) => shownFile(file, mates));
}

/** The newest files of a project, or with null of General, each with its note. Only from notes `userId` can read. */
async function filesIn(db: Db, userId: string, folderId: string | null) {
  const rows = await db
    .select({ file: f, note: { id: c.id, title: c.title } })
    .from(f)
    .innerJoin(c, eq(c.id, f.captureId))
    .where(and(readableNote(userId), inFolder(folderId), arrived))
    .orderBy(desc(f.uploadedAt), desc(f.id))
    .limit(FILES_SHOWN);
  const mates = await teammateNames(db, userId, rows.map(({ file }) => file.authorId ?? file.userId));
  return rows.map(({ file, note }) => ({ ...shownFile(file, mates), note }));
}

/** A file someone may read, by the note it is kept with. */
export async function readFile(db: Db, userId: string, id: string) {
  const [found] = await db.select({ file: f, note: { id: c.id, title: c.title } }).from(f).innerJoin(c, eq(c.id, f.captureId)).where(and(eq(f.id, id), arrived, readableNote(userId))).limit(1);
  if (!found) throw new VaultError(`No file has the id "${id}". get on a note lists its files.`, 404);
  return found;
}

const TYPES: Record<string, string> = {
  txt: 'text/plain', log: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html', xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', pdf: 'application/pdf', zip: 'application/zip',
};
const typeOf = (name: string) => TYPES[/\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? ''] ?? 'application/octet-stream';
/** Whether a model can read it as text. */
export const isText = (contentType: string) => /^text\/|^application\/(json|xml|x-ndjson|javascript|yaml|toml)\b|\+(json|xml)$/.test(contentType);

/** Makes room for a file on a note. Its bytes come next, through `storeFile`. */
export async function newFile(db: Db, userId: string, by: Author, input: { noteId: string; name: unknown; contentType?: unknown }, now = Date.now()): Promise<FileRow> {
  const note = await readNote(db, userId, input.noteId);
  await refuseViewer(db, userId, note);
  const name = line(input.name, 'name', 200).split(/[\\/]/).pop()?.trim() ?? '';
  if (!name || name === '.' || name === '..') throw new VaultError('name is required: the file\'s name with its ending, such as "report.pdf".');
  const given = line(input.contentType, 'content_type', 100).toLowerCase();
  if (given && !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(given)) throw new VaultError('content_type must look like "image/png". Leave it out to go by the name.');
  const [[here], [used]] = await Promise.all([
    db.select({ n: sql<number>`count(*)` }).from(f).where(and(eq(f.captureId, note.id), or(arrived, sql`${f.createdAt} > ${now - LINK_MS}`))),
    db.select({ bytes: sql<number>`coalesce(sum(${f.bytes}), 0)` }).from(f).where(eq(f.userId, note.userId)),
  ]);
  if (here.n >= FILES_PER_NOTE) throw new VaultError(`A note keeps up to ${FILES_PER_NOTE} files. Put more on another note and link the two with [[its title]].`, 409);
  if (used.bytes >= FILES_MAX_BYTES) throw new VaultError('This account has used all its room for files (2 GB). Tell the user: removing files in the vault frees it.', 409);
  const id = pid('file');
  const [row] = await db
    .insert(f)
    .values({
      id,
      userId: note.userId,
      captureId: note.id,
      name,
      contentType: given || typeOf(name),
      r2Key: `users/${note.userId}/captures/${note.id}/files/${id}`,
      secret: `${crypto.randomUUID()}${crypto.randomUUID()}`,
      authorId: by.userId,
      agent: by.agent,
      connection: by.connection,
      createdAt: now,
    })
    .returning();
  return row;
}

/** Puts a file's bytes in place, once, and logs it. */
export async function storeFile(db: Db, bucket: R2Bucket, file: FileRow, body: Uint8Array, now = Date.now()): Promise<NoteFile> {
  if (!body.byteLength) throw new VaultError('The file is empty.');
  if (body.byteLength > FILE_MAX_BYTES) throw new VaultError(`The file is too large: the limit is ${FILE_MAX_BYTES / 1024 / 1024} MB.`, 413);
  // Always as plain bytes: nothing an agent sent is ever shown as a page of ours, whatever it says it is.
  await bucket.put(file.r2Key, body, { httpMetadata: { contentType: 'application/octet-stream' } });
  const [stored] = await db.update(f).set({ uploadedAt: now, bytes: body.byteLength }).where(and(eq(f.id, file.id), isNull(f.uploadedAt))).returning();
  if (!stored) throw new VaultError('That file was already sent. To send another version, attach it again.', 409);
  await noteEntry(db, file.captureId, { userId: file.authorId ?? file.userId, agent: file.agent, connection: file.connection }, 'attached', file.name, { now });
  return shownFile(stored);
}

/** The note's owner's alone to do. */
export async function deleteFile(db: Db, bucket: R2Bucket, userId: string, id: string): Promise<void> {
  const { file } = await readFile(db, userId, id);
  if (file.userId !== userId) throw new VaultError('Only the person whose note this is can remove its files.', 403);
  await bucket.delete(file.r2Key);
  await db.delete(f).where(eq(f.id, file.id));
}

export type LinkPurpose = 'upload' | 'download';

async function signature(file: Pick<FileRow, 'id' | 'secret'>, purpose: LinkPurpose, expires: number): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(file.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, encoder.encode(`${purpose}:${file.id}:${expires}`));
  return Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A link that needs no key, for one file and one purpose, for a few minutes: what an agent hands to curl. */
export async function fileLink(origin: string, file: FileRow, purpose: LinkPurpose, now = Date.now()) {
  const expires = now + LINK_MS;
  return { url: `${origin}/files/${file.id}?expires=${expires}&sig=${await signature(file, purpose, expires)}`, expires_at: iso(expires) };
}

/** The file a link opens, or null when the link is wrong, over, or its note is gone. */
export async function linkedFile(db: Db, id: string, purpose: LinkPurpose, params: URLSearchParams, now = Date.now()): Promise<FileRow | null> {
  const expires = Number(params.get('expires'));
  const given = params.get('sig') ?? '';
  if (!Number.isSafeInteger(expires) || expires <= now || !/^[0-9a-f]{64}$/.test(given)) return null;
  const [found] = await db.select({ file: f }).from(f).innerJoin(c, eq(c.id, f.captureId)).where(and(eq(f.id, id), isNull(c.deletedAt), purpose === 'upload' ? isNull(f.uploadedAt) : arrived)).limit(1);
  if (!found) return null;
  const right = await signature(found.file, purpose, expires);
  let differs = 0;
  for (let i = 0; i < right.length; i += 1) differs |= right.charCodeAt(i) ^ given.charCodeAt(i);
  return differs === 0 ? found.file : null;
}

/** Sends a file to be saved, never shown: it may be a page with scripts in it. */
export async function fileResponse(bucket: R2Bucket, file: FileRow): Promise<Response | null> {
  const object = await bucket.get(file.r2Key);
  if (!object) return null;
  return new Response(object.body as unknown as ReadableStream, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(object.size),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    },
  });
}

// ---- Projects ----

/** Makes a project, or gives back the one that already has the name: two agents never make it twice. */
export async function ensureProject(db: Db, by: Author, input: { name: unknown; about?: unknown; match?: unknown }) {
  const { userId } = by;
  const name = line(input.name, 'name', PROJECT_LIMITS.name);
  if (!name) throw new VaultError('name is required');
  if (name.toLowerCase() === GENERAL.toLowerCase()) throw new VaultError(`"${GENERAL}" is where things without a project are. Pick another name.`);
  const about = text(input.about, 'about', PROJECT_LIMITS.about) || null;
  if (input.match !== undefined && !(Array.isArray(input.match) && input.match.every((term) => typeof term === 'string'))) throw new VaultError('match must be a list of words');
  const shown = (project: Pick<Project, 'name' | 'about' | 'match' | 'shared'>, created: boolean) =>
    ({ name: project.name, about: project.about, match: project.match, created, shared_with_team: project.shared });
  const find = async () => (await projectsRepo.listForUser(db, userId)).filter((project) => project.name.toLowerCase() === name.toLowerCase());
  const [existing] = await find();
  if (existing) return shown(existing, false);
  if ((await projectsRepo.countOwn(db, userId)) >= PROJECTS_MAX) throw new VaultError(`There are already ${PROJECTS_MAX} projects. Use one of them, or ask the user to remove some.`, 409);
  const id = await projectsRepo.create(db, userId, { name, about, ...(input.match ? { match: input.match } : {}) });
  // Two agents at the same moment: the earlier one stays, and the later one takes its own back out.
  const [first] = (await find()).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (first && first.id !== id) {
    await projectsRepo.remove(db, { id, userId });
    return shown(first, false);
  }
  await placeLine(db, by, { folderId: id, shared: false }, 'Made this project.').catch((error) => console.error('[vault] a project was made, but not logged', id, error));
  return shown(first ?? { name, about, match: [], shared: false }, true);
}

/**
 * Lets the user's whole team work in a project they may edit. What is in it already stays its author's alone.
 */
export async function shareProject(db: Db, by: Author, value: unknown) {
  const name = line(value, 'project', PROJECT_LIMITS.name);
  if (!name) throw new VaultError('project is required');
  const named = (await projectsRepo.listForUser(db, by.userId)).filter((project) => project.name.toLowerCase() === name.toLowerCase());
  const own = named.find((one) => !one.shared && one.canEdit);
  const team = named.find((one) => one.shared);
  // What is filed under the name goes to the user's own, so calling the team's one shared would mislead.
  if (own && team) throw new VaultError(`The team already has a project named "${team.name}", and this user has another of their own by that name. Nothing was changed. Ask them to rename theirs on eavesy.com first.`, 409);
  const project = own ?? team ?? named[0];
  if (!project) throw new VaultError(`No project is named "${name}". See list_projects, or make it with create_project.`, 404);
  if (!project.shared) {
    const result = await projectsRepo.update(db, { id: project.id, userId: by.userId, shared: true });
    if (result === 'no_team') throw new VaultError('This user is not in a team, so there is nobody to share with and nothing was changed. They can make a team or accept an invite at https://eavesy.com/app/team.', 409);
    if (result !== 'ok') throw new VaultError(`"${project.name}" belongs to someone else, so only they can share it with the team. Nothing was changed.`, 403);
    await placeLine(db, by, { folderId: project.id, shared: true }, 'Shared this project with the team.').catch((error) => console.error('[vault] a project was shared, but not logged', project.id, error));
  }
  return { name: project.name, shared_with_team: true, already_shared: project.shared };
}
