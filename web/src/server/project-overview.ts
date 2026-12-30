import { and, desc, gt, inArray, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import * as schema from '@/db/schema';
import { ACTIVE_MS } from './agent-room';
import { readable } from './project-sharing';
import { readableNote } from './vault';

export interface PlaceOverview {
  notes: number;
  /** Unfinished shared tasks. */
  tasks: number;
  /** Names of the agents at work there. */
  agents: string[];
  /** When a note or an unfinished task there last changed, in ms. */
  changed: number;
}

/** What is going on in each project `userId` can see, by its id, and in what has none as `general`. */
export async function projectOverview(db: DrizzleD1Database<typeof schema>, userId: string, now = Date.now()): Promise<Record<string, PlaceOverview>> {
  const { captures: c, agentTasks: t, agentPresence: p } = schema;
  const count = sql<number>`count(*)`;
  const [notes, tasks, agents] = await Promise.all([
    db.select({ folderId: c.folderId, n: count, changed: sql<number>`max(${c.updatedAt})` }).from(c).where(readableNote(userId)).groupBy(c.folderId),
    db.select({ folderId: t.folderId, n: count, changed: sql<number>`max(${t.updatedAt})` }).from(t).where(and(readable(t, userId), inArray(t.status, ['open', 'working', 'blocked']))).groupBy(t.folderId),
    // One name on two connections is named once.
    db.select({ folderId: p.folderId, agent: p.agent }).from(p).where(and(readable(p, userId), gt(p.seenAt, now - ACTIVE_MS))).groupBy(p.folderId, p.agent).orderBy(desc(sql`max(${p.seenAt})`)),
  ]);
  const places: Record<string, PlaceOverview> = {};
  const place = (id: string | null) => (places[id ?? 'general'] ??= { notes: 0, tasks: 0, agents: [], changed: 0 });
  for (const row of notes) Object.assign(place(row.folderId), { notes: row.n, changed: row.changed });
  for (const row of tasks) {
    const at = place(row.folderId);
    Object.assign(at, { tasks: row.n, changed: Math.max(at.changed, row.changed) });
  }
  for (const row of agents) place(row.folderId).agents.push(row.agent);
  return places;
}
