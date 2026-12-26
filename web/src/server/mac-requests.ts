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
 * Relative imports only: the MCP Worker uses this module directly.
 */
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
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

/** A request as a Mac receives it. */
export interface MacRequest {
  id: string;
  operation: 'check';
  source: string;
}

export type MacCheck =
  | { status: 'ready' }
  | { status: 'offline'; last_seen: string }
  | { status: 'not_enabled' };

/** Turns cloud access on for a Mac, or notes that it is still there. */
export async function joinLink(db: Db, userId: string, deviceId: string, now = Date.now()): Promise<void> {
  await db
    .insert(schema.macLinks)
    .values({ deviceId, userId, seenAt: now })
    .onConflictDoUpdate({
      target: schema.macLinks.deviceId,
      set: { userId, seenAt: now },
      setWhere: sql`${schema.macLinks.seenAt} <= ${now - SEEN_WRITE_MS} OR ${schema.macLinks.userId} <> ${userId}`,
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
 * gets nothing done.
 */
export async function takeRequests(db: Db, userId: string, deviceId: string, now = Date.now()): Promise<MacRequest[]> {
  const open = and(
    eq(schema.macRequests.userId, userId),
    eq(schema.macRequests.status, 'pending'),
    gt(schema.macRequests.expiresAt, now),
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
  return db
    .update(schema.macRequests)
    .set({ status: 'taken', deviceId })
    .where(and(open, inArray(schema.macRequests.id, waiting.map((row) => row.id))))
    .returning({ id: schema.macRequests.id, operation: schema.macRequests.operation, source: schema.macRequests.source });
}

/** The Mac that took a request says how it went. False when it isn't that Mac's, is too late, or the connection lost its access. */
export async function finishRequest(
  db: Db,
  userId: string,
  deviceId: string,
  id: string,
  status: 'done' | 'failed',
  now = Date.now(),
): Promise<boolean> {
  const rows = await db
    .update(schema.macRequests)
    .set({ status })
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

export interface CheckOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Asks the user's Macs to answer, and waits a few seconds for one that does.
 * A real round trip, not a guess from when a Mac was last seen. The
 * connection is checked when a Mac takes the request and again when it answers.
 */
export async function checkMac(
  db: Db,
  from: { userId: string; mcpTokenId: string; source: string },
  wake: (userId: string) => Promise<void>,
  options: CheckOptions = {},
): Promise<MacCheck> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const [link] = await db
    .select({ seenAt: schema.macLinks.seenAt })
    .from(schema.macLinks)
    // A Mac signed out since then can't be reached.
    .where(and(
      eq(schema.macLinks.userId, from.userId),
      sql`EXISTS (SELECT 1 FROM device_tokens d WHERE d.device_id = ${schema.macLinks.deviceId} AND d.user_id = ${from.userId} AND d.revoked_at IS NULL)`,
    ))
    .orderBy(desc(schema.macLinks.seenAt))
    .limit(1);
  if (!link) return { status: 'not_enabled' };

  const id = crypto.randomUUID();
  const started = now();
  const deadline = started + CHECK_WAIT_MS;
  await db.insert(schema.macRequests).values({
    id,
    userId: from.userId,
    mcpTokenId: from.mcpTokenId,
    source: sourceLabel(from.source),
    operation: 'check',
    status: 'pending',
    createdAt: started,
    expiresAt: deadline,
  });
  try {
    await wake(from.userId);
    for (;;) {
      const [row] = await db.select({ status: schema.macRequests.status }).from(schema.macRequests).where(eq(schema.macRequests.id, id)).limit(1);
      if (row?.status === 'done') return { status: 'ready' };
      // It refused: cloud access was turned off there meanwhile.
      if (row?.status === 'failed') return { status: 'not_enabled' };
      if (now() >= deadline) return { status: 'offline', last_seen: new Date(link.seenAt).toISOString() };
      await sleep(CHECK_EVERY_MS);
    }
  } finally {
    // A check is worth nothing once answered.
    await db.delete(schema.macRequests).where(eq(schema.macRequests.id, id));
  }
}
