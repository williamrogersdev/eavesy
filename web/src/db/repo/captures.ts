import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import type { AppDb } from '../client';
import { pid } from '../ids';
import { captures, devices, vaultLog } from '../schema';

export type Capture = typeof captures.$inferSelect;
export type CaptureKind = Capture['kind'];
export type CaptureMode = Capture['captureMode'];
export type TranscriptStatus = Capture['transcriptStatus'];

/** The kinds a Mac shares with the user's other Macs. */
export const DEVICE_SHARED_KINDS = ['image', 'note'] as const satisfies readonly CaptureKind[];

export function isDeviceShared(kind: CaptureKind): boolean {
  return (DEVICE_SHARED_KINDS as readonly CaptureKind[]).includes(kind);
}

/**
 * A transcript `processing` for longer than this never finished: the request
 * that claimed it was cut off (the tab closed during "Saving…", or the isolate
 * went away). The next upload of the audio may claim it again.
 *
 * The claim's age is the row's `updatedAt`. Any other write to the row (a
 * rename) only pushes the claim later, never earlier, and a finished
 * transcript is not `processing` any more, so the only way to reclaim a live
 * one is a single Whisper call outlasting this, far longer than Workers AI
 * allows a request. Should it ever happen, the first result to land wins and
 * the other is dropped (`setTranscript` with `ifStatus`).
 */
export const TRANSCRIPT_CLAIM_TTL_MS = 15 * 60 * 1_000;

export type CreateCaptureArgs = {
  /** Given when the caller already named the R2 object after it. */
  id?: string;
  userId: string;
  kind: CaptureKind;
  captureMode: CaptureMode;
  source?: Capture['source'];
  title: string;
  r2Key: string;
  contentType: string;
  bytes: number;
  durationSec?: number | null;
  width?: number | null;
  height?: number | null;
  folderId?: string | null;
  /** A note the project's other people read (server/project-sharing.ts says when). */
  shared?: boolean;
  transcript?: string | null;
  transcriptStatus?: TranscriptStatus;
  transcriptError?: string | null;
  appName?: string | null;
  /** The assistant connection (mcp_tokens.id) that saved a note. */
  savedByConnectionId?: string | null;
  /** 'person' on a note a person wrote in Eavesy. */
  noteAuthor?: 'person' | null;
  bundleId?: string | null;
  windowTitle?: string | null;
  pageUrl?: string | null;
  selectedText?: string | null;
  axText?: string | null;
  userNote?: string | null;
  contextMd?: string | null;
  clientCaptureId?: string | null;
  deviceId?: string | null;
  createdAt?: number;
};

export async function create(db: AppDb, args: CreateCaptureArgs): Promise<string> {
  const { id, insert } = createStatement(db, args);
  await insert;
  return id;
}

/** The insert `create` runs, to put in a `db.batch` with what must land with it. */
export function createStatement(db: AppDb, args: CreateCaptureArgs) {
  const id = args.id ?? pid('cap');
  const now = Date.now();
  const insert = db.insert(captures).values({
    id,
    userId: args.userId,
    kind: args.kind,
    captureMode: args.captureMode,
    source: args.source ?? 'web',
    title: args.title,
    r2Key: args.r2Key,
    contentType: args.contentType,
    bytes: args.bytes,
    durationSec: args.durationSec ?? null,
    width: args.width ?? null,
    height: args.height ?? null,
    transcript: args.transcript ?? null,
    transcriptStatus: args.transcriptStatus ?? 'none',
    transcriptError: args.transcriptError ?? null,
    appName: args.appName ?? null,
    savedByConnectionId: args.savedByConnectionId ?? null,
    noteAuthor: args.noteAuthor ?? null,
    bundleId: args.bundleId ?? null,
    windowTitle: args.windowTitle ?? null,
    pageUrl: args.pageUrl ?? null,
    selectedText: args.selectedText ?? null,
    axText: args.axText ?? null,
    userNote: args.userNote ?? null,
    contextMd: args.contextMd ?? null,
    folderId: args.folderId ?? null,
    shared: args.shared ?? false,
    clientCaptureId: args.clientCaptureId ?? null,
    deviceId: args.deviceId ?? null,
    createdAt: args.createdAt ?? now,
    updatedAt: now,
  });
  return { id, insert, updatedAt: now };
}

/** A desktop upload already received under this Mac-side id, deleted or not. */
export async function getByClientId(
  db: AppDb,
  args: { userId: string; clientCaptureId: string },
): Promise<Capture | null> {
  const rows = await db
    .select()
    .from(captures)
    .where(and(eq(captures.userId, args.userId), eq(captures.clientCaptureId, args.clientCaptureId)))
    .limit(1);
  return rows[0] ?? null;
}

/** Images and notes another device can bring into its history: everything not uploaded by `exceptDeviceId`. */
export async function listForDevice(
  db: AppDb,
  args: { userId: string; exceptDeviceId?: string; limit: number; offset: number },
) {
  return await db
    .select({
      id: captures.id,
      kind: captures.kind,
      clientCaptureId: captures.clientCaptureId,
      title: captures.title,
      contentType: captures.contentType,
      bytes: captures.bytes,
      // A note's transcript is its whole text, which the Mac downloads anyway.
      transcript: sql<string | null>`CASE WHEN ${captures.kind} = 'note' THEN NULL ELSE ${captures.transcript} END`,
      createdAt: captures.createdAt,
      deviceName: devices.name,
      // The connection that wrote a note over MCP, as the web library names it.
      savedBy: sql<string | null>`CASE WHEN ${captures.kind} = 'note' AND ${captures.source} = 'web' THEN ${captures.appName} END`,
    })
    .from(captures)
    .leftJoin(devices, eq(devices.id, captures.deviceId))
    .where(
      and(
        eq(captures.userId, args.userId),
        inArray(captures.kind, [...DEVICE_SHARED_KINDS]),
        isNull(captures.deletedAt),
        args.exceptDeviceId
          ? or(isNull(captures.deviceId), ne(captures.deviceId, args.exceptDeviceId))
          : undefined,
      ),
    )
    .orderBy(desc(captures.createdAt), desc(captures.id))
    .limit(args.limit)
    .offset(args.offset);
}

/**
 * Notes changed after a cursor, oldest change first, from every device
 * (the one asking too): a Mac brings in edits made on the user's other Macs,
 * including edits to notes it first wrote itself. The cursor is the last
 * change seen and its id, for notes changed at the same moment.
 */
export async function listNoteChanges(
  db: AppDb,
  args: { userId: string; since: number; afterId: string; limit: number },
) {
  return await db
    .select({
      id: captures.id,
      clientCaptureId: captures.clientCaptureId,
      title: captures.title,
      contentType: captures.contentType,
      createdAt: captures.createdAt,
      updatedAt: captures.updatedAt,
    })
    .from(captures)
    .where(
      and(
        eq(captures.userId, args.userId),
        eq(captures.kind, 'note'),
        isNull(captures.deletedAt),
        or(
          gt(captures.updatedAt, args.since),
          and(eq(captures.updatedAt, args.since), gt(captures.id, args.afterId)),
        ),
      ),
    )
    .orderBy(asc(captures.updatedAt), asc(captures.id))
    .limit(args.limit);
}

/** Who changed a note and how, for the vault's log (server/vault.ts). A person has no agent or connection. */
export interface NoteChange {
  action: 'created' | 'added' | 'rewrote' | 'renamed' | 'moved' | 'attached';
  /** Whose agent, or who, did it: not always the note's owner. */
  authorId: string;
  agent?: string | null;
  connection?: string | null;
  text?: string | null;
  /** The object with the text before this change, when it is worth keeping. The caller must then not delete it. */
  keptR2Key?: string | null;
  /** For its owner alone, though the note is shared. */
  ownerOnly?: boolean;
}

/** Writes a note's log entry from the note as it then is: under its owner, and shared if the note is. */
export function logChange(db: AppDb, captureId: string, change: NoteChange, options: { now?: number; ifR2Key?: string } = {}) {
  const { action, authorId, agent, connection, text, keptR2Key, ownerOnly } = change;
  return db.insert(vaultLog).select(
    db
      .select({
        id: sql<number>`NULL`.as('id'),
        userId: captures.userId,
        captureId: captures.id,
        folderId: sql<string | null>`NULL`.as('folder_id'),
        shared: (ownerOnly ? sql<boolean>`0` : sql<boolean>`${captures.shared}`).as('entry_shared'),
        authorId: sql<string | null>`${authorId}`.as('author_id'),
        action: sql<typeof action>`${action}`.as('action'),
        agent: sql<string | null>`${agent ?? null}`.as('agent'),
        connection: sql<string | null>`${connection ?? null}`.as('connection'),
        text: sql<string | null>`${text ?? null}`.as('text'),
        r2Key: sql<string | null>`${keptR2Key ?? null}`.as('kept_r2_key'),
        requestKey: sql<string | null>`NULL`.as('request_key'),
        createdAt: sql<number>`${options.now ?? Date.now()}`.as('logged_at'),
      })
      .from(captures)
      .where(and(eq(captures.id, captureId), options.ifR2Key === undefined ? undefined : eq(captures.r2Key, options.ifR2Key))),
  );
}

/** Saves a person makes this close together are one edit in the log: an editor that saves as you type isn't twenty versions. */
const ONE_EDIT_MS = 10 * 60 * 1_000;

/** The log entry for a person's edit, or none while it goes on from their last one. */
export async function personEdit(db: AppDb, authorId: string, captureId: string, r2Key: string, now = Date.now()): Promise<NoteChange | undefined> {
  const [last] = await db
    .select({ action: vaultLog.action, connection: vaultLog.connection, authorId: sql<string>`coalesce(${vaultLog.authorId}, ${vaultLog.userId})`, createdAt: vaultLog.createdAt })
    .from(vaultLog)
    .where(eq(vaultLog.captureId, captureId))
    .orderBy(desc(vaultLog.id))
    .limit(1);
  if (last?.action === 'rewrote' && last.connection === null && last.authorId === authorId && last.createdAt > now - ONE_EDIT_MS) return undefined;
  return { action: 'rewrote', authorId, keptR2Key: r2Key };
}

/**
 * Points a note at its new text (and title, when given) after an edit on one
 * of the user's Macs. Returns the change time, or null when there is no such
 * live note. The change time is past every other note of the user's, so the
 * change feed's cursor never skips an edit: not one made in the same
 * millisecond, nor one stamped by a server whose clock runs behind.
 */
export async function replaceNote(
  db: AppDb,
  args: {
    captureId: string;
    userId: string;
    text: string;
    bytes: number;
    r2Key: string;
    /** Only while the row still points at this object: null when another edit moved it first. */
    ifR2Key?: string;
    /** Only while the note has not changed after this time: null when someone edited it since. */
    ifNotUpdatedAfter?: number;
    title?: string | null;
    /** Logged in the same transaction, and only if the note did change. */
    change?: NoteChange;
  },
): Promise<number | null> {
  const newest = sql`(SELECT COALESCE(MAX(c.updated_at), 0) + 1 FROM captures AS c WHERE c.user_id = ${args.userId} AND c.kind = 'note')`;
  const update = db
    .update(captures)
    .set({
      transcript: args.text,
      transcriptStatus: 'complete',
      transcriptError: null,
      bytes: args.bytes,
      r2Key: args.r2Key,
      ...(args.title ? { title: args.title } : {}),
      updatedAt: sql`MAX(${Date.now()}, ${newest})`,
    })
    .where(
      and(
        eq(captures.id, args.captureId),
        eq(captures.userId, args.userId),
        eq(captures.kind, 'note'),
        isNull(captures.deletedAt),
        args.ifR2Key === undefined ? undefined : eq(captures.r2Key, args.ifR2Key),
        args.ifNotUpdatedAfter === undefined ? undefined : lte(captures.updatedAt, args.ifNotUpdatedAfter),
      ),
    )
    .returning({ updatedAt: captures.updatedAt });
  if (!args.change) return (await update)[0]?.updatedAt ?? null;
  // Every edit writes an object of its own, so a row on this one means this update landed.
  const log = logChange(db, args.captureId, args.change, { ifR2Key: args.r2Key });
  const [rows] = await db.batch([update, log]);
  return rows[0]?.updatedAt ?? null;
}

/** Returns false when `ifStatus` was given and the row had moved on. */
export async function setTranscript(
  db: AppDb,
  args: {
    captureId: string;
    userId: string;
    status: TranscriptStatus;
    transcript?: string | null;
    error?: string | null;
    /** Only write while the transcript is still at this status. */
    ifStatus?: TranscriptStatus;
  },
): Promise<boolean> {
  const rows = await db
    .update(captures)
    .set({
      transcriptStatus: args.status,
      transcript: args.transcript ?? null,
      transcriptError: args.error ?? null,
      updatedAt: Date.now(),
    })
    .where(
      and(
        eq(captures.id, args.captureId),
        eq(captures.userId, args.userId),
        args.ifStatus === undefined ? undefined : eq(captures.transcriptStatus, args.ifStatus),
      ),
    )
    .returning({ id: captures.id });
  return rows.length > 0;
}

/**
 * Moves a capture's transcript from `from` to `to` only if it is still at
 * `from`, so a transcript is worked on (and paid for) once. False otherwise.
 */
export async function claimTranscript(
  db: AppDb,
  args: {
    captureId: string;
    userId: string;
    from: TranscriptStatus;
    to: TranscriptStatus;
    /** Also take over a row already at `to` that has sat there this long. */
    staleAfterMs?: number;
    error?: string | null;
  },
): Promise<boolean> {
  const now = Date.now();
  const claimable =
    args.staleAfterMs === undefined
      ? eq(captures.transcriptStatus, args.from)
      : or(
          eq(captures.transcriptStatus, args.from),
          and(eq(captures.transcriptStatus, args.to), lt(captures.updatedAt, now - args.staleAfterMs)),
        );
  const rows = await db
    .update(captures)
    .set({ transcriptStatus: args.to, transcriptError: args.error ?? null, updatedAt: now })
    .where(and(eq(captures.id, args.captureId), eq(captures.userId, args.userId), claimable, isNull(captures.deletedAt)))
    .returning({ id: captures.id });
  return rows.length > 0;
}

export async function listForUser(
  db: AppDb,
  args: { userId: string; limit?: number },
): Promise<Capture[]> {
  return await db
    .select()
    .from(captures)
    .where(and(eq(captures.userId, args.userId), isNull(captures.deletedAt)))
    .orderBy(desc(captures.createdAt))
    .limit(args.limit ?? 100);
}

/**
 * Newest first; `before` (a `createdAt`) pages back through older captures.
 * Notes come with the start of their text, since most are titled just "Note".
 */
export async function listSummariesForUser(db: AppDb, args: { userId: string; limit?: number; before?: number }) {
  return await db
    .select({
      id: captures.id,
      kind: captures.kind,
      captureMode: captures.captureMode,
      title: captures.title,
      contentType: captures.contentType,
      bytes: captures.bytes,
      durationSec: captures.durationSec,
      width: captures.width,
      height: captures.height,
      r2Key: captures.r2Key,
      transcriptStatus: captures.transcriptStatus,
      folderId: captures.folderId,
      source: captures.source,
      appName: captures.appName,
      savedByConnectionId: captures.savedByConnectionId,
      noteAuthor: captures.noteAuthor,
      excerpt: sql<string | null>`case when ${captures.kind} = 'note' then substr(${captures.transcript}, 1, 240) end`,
      createdAt: captures.createdAt,
    })
    .from(captures)
    .where(
      and(
        eq(captures.userId, args.userId),
        isNull(captures.deletedAt),
        args.before === undefined ? undefined : lt(captures.createdAt, args.before),
      ),
    )
    .orderBy(desc(captures.createdAt))
    .limit(args.limit ?? 100);
}

export async function get(
  db: AppDb,
  args: { captureId: string; userId: string },
): Promise<Capture | null> {
  const rows = await db
    .select()
    .from(captures)
    .where(
      and(
        eq(captures.id, args.captureId),
        eq(captures.userId, args.userId),
        isNull(captures.deletedAt),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Files a capture under a project, or under none. False when the capture isn't the user's. `shared`: the
 * project's other people read it from now on. Only a note can be, and never one of `remember`'s memories.
 */
export async function setProject(
  db: AppDb,
  args: { captureId: string; userId: string; folderId: string | null; shared?: boolean },
): Promise<boolean> {
  const mine = and(eq(captures.id, args.captureId), eq(captures.userId, args.userId), isNull(captures.deletedAt));
  const shared = args.shared && args.folderId
    ? sql`(${captures.kind} = 'note' AND ${captures.captureMode} = 'note' AND NOT EXISTS (SELECT 1 FROM agent_memories am WHERE am.capture_id = ${captures.id}))`
    : false;
  const [, rows] = await db.batch([
    // What the people of the project it leaves could look back at is not for those of the next one.
    db.update(vaultLog).set({ shared: false }).where(and(eq(vaultLog.captureId, args.captureId), sql`EXISTS (SELECT 1 FROM captures c WHERE c.id = ${args.captureId} AND c.user_id = ${args.userId} AND c.folder_id IS NOT ${args.folderId})`)),
    db.update(captures).set({ folderId: args.folderId, shared, updatedAt: Date.now() }).where(mine).returning({ id: captures.id }),
  ]);
  return rows.length > 0;
}

export async function rename(
  db: AppDb,
  args: { captureId: string; userId: string; title: string },
): Promise<void> {
  await db
    .update(captures)
    .set({ title: args.title, updatedAt: Date.now() })
    .where(and(eq(captures.id, args.captureId), eq(captures.userId, args.userId)));
}

/** False when there was no such capture, or it was already deleted. */
export async function softDelete(
  db: AppDb,
  args: { captureId: string; userId: string },
): Promise<boolean> {
  const now = Date.now();
  const rows = await db
    .update(captures)
    .set({ deletedAt: now, updatedAt: now })
    .where(and(eq(captures.id, args.captureId), eq(captures.userId, args.userId), isNull(captures.deletedAt)))
    .returning({ id: captures.id });
  return rows.length > 0;
}

/**
 * Records the small JPEG the uploading device cut for an image. Moves
 * `updatedAt`, so a device that read the row before the thumbnail arrived is
 * given it again with `hasThumb` set.
 */
export async function setThumb(
  db: AppDb,
  args: { captureId: string; userId: string; thumbR2Key: string },
): Promise<boolean> {
  const rows = await db
    .update(captures)
    .set({ thumbR2Key: args.thumbR2Key, updatedAt: Date.now() })
    .where(
      and(
        eq(captures.id, args.captureId),
        eq(captures.userId, args.userId),
        eq(captures.kind, 'image'),
        isNull(captures.deletedAt),
      ),
    )
    .returning({ id: captures.id });
  return rows.length > 0;
}

/**
 * The text a phone recognized in a picture, kept in `transcript` (unused for
 * images until now). Returns the change time, or null when there is no such
 * live image.
 */
export async function setImageText(
  db: AppDb,
  args: { captureId: string; userId: string; text: string },
): Promise<number | null> {
  const now = Date.now();
  const rows = await db
    .update(captures)
    .set({ transcript: args.text, transcriptStatus: 'complete', transcriptError: null, updatedAt: now })
    .where(
      and(
        eq(captures.id, args.captureId),
        eq(captures.userId, args.userId),
        eq(captures.kind, 'image'),
        isNull(captures.deletedAt),
      ),
    )
    .returning({ updatedAt: captures.updatedAt });
  return rows[0]?.updatedAt ?? null;
}
