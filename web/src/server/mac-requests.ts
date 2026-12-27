/**
 * The Mac link (docs/plans/agent-architecture.md): how an agent on a remote MCP
 * connection reaches the user's Mac. The agent's tool call stores a request
 * here and the user's hub wakes their Macs; a Mac with cloud access on picks
 * the request up over its own signed-in connection, does it, and posts the
 * result back. The wake-up carries nothing, so a missed one costs only time.
 *
 * A request is taken by one Mac, once. It is never handed out again: a Mac
 * that went away mid-way may already have acted.
 *
 * An app task is the `mac_propose` request that started it. Only the connection
 * that asked can go on with it, and only the Mac that took it gets the rest.
 * Whether it may use the app is decided on the Mac, by the user, every time.
 *
 * Relative imports only: the MCP Worker uses this module directly.
 */
import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { z } from 'zod';
import * as schema from '../db/schema';
import { sourceLabel } from './agent-inbox';

type Db = DrizzleD1Database<typeof schema>;

/** How long a "check the Mac" call waits. An awake Mac answers well within it. */
export const CHECK_WAIT_MS = 8_000;
const CHECK_EVERY_MS = 300;
/** Requests one Mac picks up at a time. */
const PER_PICKUP = 10;
/** `seen_at` is written at most this often. */
const SEEN_WRITE_MS = 60_000;
/** A Mac with cloud access on that hasn't asked for this long is forgotten; it registers again when it's back. */
export const LINK_RETAIN_MS = 30 * 24 * 60 * 60 * 1000;
/** How long one app call waits. The Mac gives its own answer within 8 seconds, plus the way there and back. */
export const APP_WAIT_MS = 15_000;
/** How long `mac_wait` waits for a change, over as many 5-second waits on the Mac as fit. */
export const CHANGE_WAIT_MS = 40_000;
/** A task nobody asked about for this long is forgotten. The Mac ends it well before. */
const JOB_MS = 2 * 60 * 60 * 1000;
/** The most a Mac may answer with: a picture of a window, mostly. D1 holds 2 MB in a row. */
export const RESULT_MAX_BYTES = 1_500_000;

/** A request as a Mac receives it. */
export interface MacRequest {
  id: string;
  operation: MacOperation;
  source: string;
  args: Record<string, unknown>;
}

type MacOperation = (typeof schema.MAC_OPERATIONS)[number];
export type AppOperation = Exclude<MacOperation, 'check'>;

/** What the Mac says about a request it took. */
export type MacAnswer = { status: 'done'; result?: Record<string, unknown> } | { status: 'failed'; error?: string };

/** Who is asking: a connection on the remote MCP. */
export interface Asker {
  userId: string;
  mcpTokenId: string;
  source: string;
}

type Wake = (userId: string) => Promise<void>;

export type MacCheck =
  | { status: 'ready'; apps: boolean }
  | { status: 'offline'; last_seen: string }
  | { status: 'not_enabled' };

const poll = z.object({ apps: z.boolean().catch(false), jobs: z.array(z.uuid()).max(64).catch([]) }).catch({ apps: false, jobs: [] });

/** What a Mac says when it asks for requests. An older one says nothing: it only answers checks. */
export const readPoll = (body: unknown): { apps: boolean; jobs: string[] } => poll.parse(body);

/** Turns cloud access on for a Mac, or notes that it is still there. */
export async function joinLink(db: Db, userId: string, deviceId: string, apps: boolean, now = Date.now()): Promise<void> {
  await db
    .insert(schema.macLinks)
    .values({ deviceId, userId, seenAt: now, apps })
    .onConflictDoUpdate({
      target: schema.macLinks.deviceId,
      set: { userId, seenAt: now, apps },
      setWhere: sql`${schema.macLinks.seenAt} <= ${now - SEEN_WRITE_MS} OR ${schema.macLinks.userId} <> ${userId} OR ${schema.macLinks.apps} <> ${apps ? 1 : 0}`,
    });
}

/** Cloud access was turned off on this Mac. */
export async function leaveLink(db: Db, userId: string, deviceId: string): Promise<void> {
  await db.delete(schema.macLinks).where(and(eq(schema.macLinks.deviceId, deviceId), eq(schema.macLinks.userId, userId)));
}

/** The connection that asked is still signed in and still has Mac access. */
const stillAllowed = (userId: string, now: number) =>
  sql`EXISTS (SELECT 1 FROM mcp_tokens t WHERE t.id = ${schema.macRequests.mcpTokenId} AND t.user_id = ${userId}
    AND t.revoked_at IS NULL AND COALESCE(t.refresh_expires_at, t.expires_at, t.created_at + 7776000000) > ${now}
    AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(t.scopes_json) THEN t.scopes_json ELSE '[]' END) WHERE value = 'mac'))`;

/**
 * Hands a Mac the requests no other Mac has taken. The connection that asked is
 * checked again here: one revoked, expired or without Mac access since then
 * gets nothing done. `apps` says whether this Mac knows the app tools.
 */
export async function takeRequests(db: Db, userId: string, deviceId: string, apps: boolean, now = Date.now()): Promise<MacRequest[]> {
  const open = and(
    eq(schema.macRequests.userId, userId),
    eq(schema.macRequests.status, 'pending'),
    gt(schema.macRequests.expiresAt, now),
    or(isNull(schema.macRequests.deviceId), eq(schema.macRequests.deviceId, deviceId)),
    apps ? undefined : eq(schema.macRequests.operation, 'check'),
    stillAllowed(userId, now),
  );
  const waiting = await db
    .select({ id: schema.macRequests.id })
    .from(schema.macRequests)
    .where(open)
    .orderBy(schema.macRequests.createdAt)
    .limit(PER_PICKUP);
  if (!waiting.length) return [];
  // Taken in one statement, so two Macs asking at once never both get one.
  const taken = await db
    .update(schema.macRequests)
    .set({
      status: 'taken',
      deviceId,
      // From here it's a task on that Mac, whether or not its answer gets through.
      expiresAt: sql`CASE WHEN ${schema.macRequests.operation} = 'mac_propose' THEN ${now + JOB_MS} ELSE ${schema.macRequests.expiresAt} END`,
    })
    .where(and(open, inArray(schema.macRequests.id, waiting.map((row) => row.id))))
    .returning({
      id: schema.macRequests.id,
      operation: schema.macRequests.operation,
      source: schema.macRequests.source,
      argsJson: schema.macRequests.argsJson,
    });
  return taken.map(({ argsJson, ...request }) => ({ ...request, args: argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {} }));
}

/**
 * Of the app tasks a Mac still has from cloud agents, the ones it should end:
 * their connection was revoked, expired or lost its Mac access.
 */
export async function endedJobs(db: Db, userId: string, deviceId: string, jobs: string[], now = Date.now()): Promise<string[]> {
  if (!jobs.length) return [];
  const live = await db
    .select({ id: schema.macRequests.id })
    .from(schema.macRequests)
    .where(
      and(
        inArray(schema.macRequests.id, jobs),
        eq(schema.macRequests.userId, userId),
        eq(schema.macRequests.deviceId, deviceId),
        gt(schema.macRequests.expiresAt, now),
        stillAllowed(userId, now),
      ),
    );
  const kept = new Set(live.map((row) => row.id));
  return jobs.filter((id) => !kept.has(id));
}

/** The Mac that took a request says how it went. False when it isn't that Mac's, is too late, or the connection lost its access. */
export async function finishRequest(
  db: Db,
  userId: string,
  deviceId: string,
  id: string,
  answer: MacAnswer,
  now = Date.now(),
): Promise<boolean> {
  const rows = await db
    .update(schema.macRequests)
    .set({ status: answer.status, resultJson: JSON.stringify((answer.status === 'done' ? answer.result : answer.error) ?? null) })
    .where(
      and(
        eq(schema.macRequests.id, id),
        eq(schema.macRequests.userId, userId),
        eq(schema.macRequests.deviceId, deviceId),
        eq(schema.macRequests.status, 'taken'),
        gt(schema.macRequests.expiresAt, now),
        stillAllowed(userId, now),
      ),
    )
    .returning({ id: schema.macRequests.id });
  return rows.length > 0;
}

export interface AskOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

type Asked =
  | { status: 'done'; deviceId: string | null; result: unknown }
  | { status: 'failed'; error: unknown }
  /** No Mac took it, and none will. */
  | { status: 'unsent' }
  /** A Mac took it and hasn't answered: it may have acted. */
  | { status: 'uncertain'; id: string };

/** Stores a request, wakes the user's Macs and waits for one to answer. The connection is checked when a Mac takes it and again when it answers. */
async function ask(
  db: Db,
  from: Asker,
  request: { operation: MacOperation; args?: Record<string, unknown>; deviceId?: string; waitMs: number },
  wake: Wake,
  options: AskOptions,
): Promise<Asked> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const id = crypto.randomUUID();
  const mine = eq(schema.macRequests.id, id);
  const started = now();
  const deadline = started + request.waitMs;
  /** Read once it's there: a picture is large, and the wait looks often. */
  const answer = async (): Promise<unknown> => {
    const [row] = await db.select({ json: schema.macRequests.resultJson }).from(schema.macRequests).where(mine).limit(1);
    return row?.json ? JSON.parse(row.json) : null;
  };
  /** The task it started, which later calls look up. */
  let keep = false;
  await db.insert(schema.macRequests).values({
    id,
    userId: from.userId,
    mcpTokenId: from.mcpTokenId,
    source: sourceLabel(from.source),
    operation: request.operation,
    status: 'pending',
    deviceId: request.deviceId,
    argsJson: request.args ? JSON.stringify(request.args) : null,
    createdAt: started,
    expiresAt: deadline,
  });
  try {
    await wake(from.userId);
    for (;;) {
      const [row] = await db
        .select({ status: schema.macRequests.status, deviceId: schema.macRequests.deviceId })
        .from(schema.macRequests)
        .where(mine)
        .limit(1);
      if (row?.status === 'done') {
        const result = await answer();
        keep = request.operation === 'mac_propose';
        return { status: 'done', deviceId: row.deviceId, result };
      }
      if (row?.status === 'failed') return { status: 'failed', error: await answer() };
      if (now() >= deadline) {
        // Taken back in one statement: a Mac can't take it after this.
        const unsent = await db.delete(schema.macRequests).where(and(mine, eq(schema.macRequests.status, 'pending'))).returning({ id: schema.macRequests.id });
        if (unsent.length) return { status: 'unsent' };
        keep = request.operation === 'mac_propose';
        return { status: 'uncertain', id };
      }
      await sleep(CHECK_EVERY_MS);
    }
  } finally {
    // What was asked and answered isn't kept.
    await (keep
      ? db.update(schema.macRequests).set({ argsJson: null, resultJson: null }).where(mine)
      : db.delete(schema.macRequests).where(mine));
  }
}

/** The user's Macs with cloud access on, latest first. A Mac signed out since then can't be reached. */
const linkedMacs = (db: Db, userId: string) =>
  db
    .select({ deviceId: schema.macLinks.deviceId, seenAt: schema.macLinks.seenAt, apps: schema.macLinks.apps })
    .from(schema.macLinks)
    .where(and(
      eq(schema.macLinks.userId, userId),
      sql`EXISTS (SELECT 1 FROM device_tokens d WHERE d.device_id = ${schema.macLinks.deviceId} AND d.user_id = ${userId} AND d.revoked_at IS NULL)`,
    ))
    .orderBy(desc(schema.macLinks.seenAt));

/**
 * Asks the user's Macs to answer, and waits a few seconds for one that does.
 * A real round trip, not a guess from when a Mac was last seen.
 */
export async function checkMac(db: Db, from: Asker, wake: Wake, options: AskOptions = {}): Promise<MacCheck> {
  const macs = await linkedMacs(db, from.userId);
  if (!macs.length) return { status: 'not_enabled' };
  const asked = await ask(db, from, { operation: 'check', waitMs: CHECK_WAIT_MS }, wake, options);
  if (asked.status === 'done') return { status: 'ready', apps: macs.some((mac) => mac.deviceId === asked.deviceId && mac.apps) };
  // It refused: cloud access was turned off there meanwhile.
  if (asked.status === 'failed') return { status: 'not_enabled' };
  return { status: 'offline', last_seen: new Date(macs[0].seenAt).toISOString() };
}

/** Why an app call came to nothing, in words for the agent. */
export class MacAppError extends Error {}

const OFFLINE = 'The Mac isn’t answering: it is asleep, or Eavesy isn’t open. Nothing was done.';

/** Passes one app tool to the Mac and returns what the Mac says. */
export async function askMacApp(
  db: Db,
  from: Asker,
  operation: AppOperation,
  args: Record<string, unknown>,
  wake: Wake,
  options: AskOptions = {},
): Promise<Record<string, unknown>> {
  const now = options.now ?? Date.now;
  const started = now();
  let deviceId: string | undefined;
  if (operation === 'mac_propose') {
    const macs = await linkedMacs(db, from.userId);
    if (!macs.length) throw new MacAppError('Cloud access is off. The user can turn it on in Eavesy on their Mac, under Settings, AI and agents, Agent sessions.');
    if (!macs.some((mac) => mac.apps)) throw new MacAppError('The user’s Mac has an older Eavesy that can’t do this yet. Ask them to update it.');
  } else {
    // The Mac writes job IDs in capitals.
    const job = typeof args.job === 'string' ? args.job.toLowerCase() : '';
    const [task] = await db
      .update(schema.macRequests)
      .set({ expiresAt: started + JOB_MS })
      .where(
        and(
          eq(schema.macRequests.id, job),
          eq(schema.macRequests.userId, from.userId),
          eq(schema.macRequests.mcpTokenId, from.mcpTokenId),
          eq(schema.macRequests.operation, 'mac_propose'),
          ne(schema.macRequests.status, 'pending'),
          gt(schema.macRequests.expiresAt, started),
        ),
      )
      .returning({ deviceId: schema.macRequests.deviceId });
    if (!task?.deviceId) throw new MacAppError('Unknown or expired task. Pass the job from your own mac_propose.');
    deviceId = task.deviceId;
  }
  for (;;) {
    const asked = await ask(db, from, { operation, args, deviceId, waitMs: APP_WAIT_MS }, wake, options);
    if (asked.status === 'unsent') throw new MacAppError(OFFLINE);
    if (asked.status === 'failed') throw new MacAppError(typeof asked.error === 'string' ? asked.error : 'The Mac refused this.');
    if (asked.status === 'uncertain') {
      if (operation === 'mac_propose') throw new MacAppError(`The Mac has the request but hasn’t confirmed it. Don’t ask again. Check mac_status with job ${asked.id}.`);
      if (APP_READS.has(operation)) throw new MacAppError('The Mac didn’t answer in time. Check mac_status before you go on.');
      throw new MacAppError('The Mac took this but didn’t confirm it, so it may have happened. Don’t repeat it. Check mac_status first.');
    }
    const result = asked.result && typeof asked.result === 'object' ? (asked.result as Record<string, unknown>) : {};
    if (operation !== 'mac_wait' || result.unchanged !== true || now() - started >= CHANGE_WAIT_MS) return result;
  }
}

/** App calls that only read, so asking again is safe. */
export const APP_READS: ReadonlySet<AppOperation> = new Set(['mac_status', 'mac_wait', 'mac_look', 'mac_picture']);
