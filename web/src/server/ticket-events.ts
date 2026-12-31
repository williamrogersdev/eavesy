/**
 * What other systems are told about a shared task, which they know as a ticket: a webhook event for each change
 * (docs/shared-tasks.md, "Other systems"). The event is written with the change, so it is neither lost nor sent
 * for a change that did not land. Relative imports only: the MCP Worker uses this module directly.
 */
import { and, asc, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import * as schema from '../db/schema';
import { joinedProjects } from './project-sharing';

type Db = DrizzleD1Database<typeof schema>;
type TaskRow = typeof schema.agentTasks.$inferSelect;
type EntryKind = typeof schema.agentTaskEntries.$inferSelect['kind'];
export type TicketEventRow = Pick<typeof schema.webhookOutbox.$inferSelect, 'id' | 'userId' | 'type' | 'dataJson' | 'createdAt'>;

const t = schema.agentTasks;
const w = schema.webhookEndpoints;

/** Where the same ticket is in another system. */
export interface TicketLink {
  system: string;
  key: string;
  url: string | null;
}

export const linkOf = (row: Pick<TaskRow, 'linkSystem' | 'linkKey' | 'linkUrl'>): TicketLink | null =>
  row.linkSystem && row.linkKey ? { system: row.linkSystem, key: row.linkKey, url: row.linkUrl } : null;

export const ticketUrl = (id: string) => `https://eavesy.com/app/agents#${id}`;

function eventType(kind: EntryKind) {
  if (kind === 'created') return 'ticket.opened';
  if (kind === 'note') return 'ticket.commented';
  return kind === 'done' || kind === 'cancelled' || kind === 'answered' ? 'ticket.closed' : 'ticket.updated';
}

export interface TicketChange {
  /** The log entry the change wrote. */
  entryId: string;
  kind: EntryKind;
  text: string;
  status: TaskRow['status'];
  link: TicketLink | null;
  ticketKind: TaskRow['kind'];
  /** The person's words this change recorded. */
  said?: object | null;
  replaces?: string | null;
  agent: string;
  /** The key or connection that made it; null for a person in Eavesy. */
  connection: string | null;
  connectionId: string | null;
}

/**
 * The event for a change: the statement that writes it if the change landed, one copy for each account that reads the
 * ticket and has a webhook on, and `sent`, which finds those copies afterwards.
 */
export function ticketEvent(db: Db, task: Pick<TaskRow, 'id' | 'title' | 'createdAt'>, change: TicketChange, now: number) {
  const id = change.entryId.replace(/^[a-z]+_/, 'evt_');
  const dataJson = JSON.stringify({
    id: task.id,
    kind: 'ticket',
    title: task.title,
    created_at: new Date(task.createdAt).toISOString(),
    url: ticketUrl(task.id),
    status: change.status,
    change: change.kind,
    text: change.text,
    link: change.link,
    ticket_kind: change.ticketKind,
    ...(change.said ? { said: change.said } : {}),
    ...(change.replaces ? { replaces: change.replaces } : {}),
    by: { agent: change.agent, key: change.connection, key_id: change.connectionId },
  });
  const lit = <T,>(value: T, name: string) => sql<T>`${value}`.as(name);
  const o = schema.webhookOutbox;
  const insert = db.insert(o).select(
    db
      .select({
        // Its own id for each account. A teammate's is told apart by its own account's.
        id: sql<string>`${id} || CASE WHEN ${w.userId} = ${t.userId} THEN '' ELSE '_' || ${w.userId} END`.as('id'),
        userId: w.userId,
        type: lit(eventType(change.kind), 'type'),
        dataJson: lit(dataJson, 'data_json'),
        createdAt: lit(now, 'created_at'),
        attempts: lit(0, 'attempts'),
      })
      .from(t)
      .innerJoin(w, isNull(w.disabledAt))
      .where(and(eq(t.id, task.id), eq(t.lastEntryId, change.entryId), or(eq(w.userId, t.userId), and(eq(t.shared, true), inArray(t.folderId, joinedProjects(w.userId))))))
      .groupBy(w.userId),
  );
  /** The copies written, to queue at once. */
  const sent = (): Promise<TicketEventRow[]> => db.select().from(o).where(and(gte(o.id, id), lt(o.id, `${id}~`))).orderBy(asc(o.id));
  return { insert, sent };
}
