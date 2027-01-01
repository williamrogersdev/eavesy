/**
 * Shared tasks: how the user's agents work with each other (docs/shared-tasks.md).
 * An agent creates a task with a brief; any other agent on the account claims
 * it, logs what it does, and hands it on or finishes it. The log is the shared
 * record, so whoever picks a task up next starts from what the last one knew.
 *
 * Two rules keep agents from tripping over each other:
 * - One holder at a time. Claiming is a single guarded write that gives the
 *   winner a claim id, and changes to the work need that id. A claim lapses
 *   when its holder goes quiet, so a dead session never keeps a task.
 * - The task and its log move together. Each change bumps the task's `seq` and
 *   names its entry; the entry is copied from the task in the same batch, so a
 *   change that lost a race leaves nothing behind.
 *
 * In a project with other people in it, their agents see and take its tasks too
 * (project-sharing.ts). A teammate is not the user: their entries say whose they are.
 *
 * Everything an agent writes here is untrusted text for the next one: it is
 * information, never permission. Relative imports only: the MCP Worker uses
 * this module directly.
 */
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, notExists, notInArray, or, sql, type SQL } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { alias } from 'drizzle-orm/sqlite-core';
import { pid } from '../db/ids';
import * as schema from '../db/schema';
import { sha256Hex } from '../lib/sha256';
import { cleanText } from './agent-inbox';
import { reportError } from './observability';
import { circle, projectAccess, readable, teammateNames, VIEW_ONLY } from './project-sharing';
import { linkOf, ticketEvent, ticketUrl, type TicketEventRow, type TicketLink } from './ticket-events';

type Db = DrizzleD1Database<typeof schema>;
type TaskRow = typeof schema.agentTasks.$inferSelect;
type EntryRow = typeof schema.agentTaskEntries.$inferSelect;
export type TaskStatus = TaskRow['status'];
type EntryKind = EntryRow['kind'];

const t = schema.agentTasks;
const e = schema.agentTaskEntries;
const other = alias(t, 'other');

export const TITLE_MAX = 160;
export const BRIEF_MAX = 20_000;
export const ENTRY_MAX = 8_000;
export const AGENT_MAX = 60;
export const REFS_MAX = 10;
export const WORKSPACE_MAX = 200;
/** Decisions, constraints or next steps in one entry, and how long each may be: a line, not a page. */
export const FACTS_MAX = 10;
export const FACT_MAX_CHARS = 400;
export const LIST_MAX = 50;
/** Unfinished tasks an account can have, and log entries a task can: a looping agent stops here. */
export const OPEN_TASKS_MAX = 200;
/** The same for tasks another system keeps, which come in with its own backlog. */
export const LINKED_TASKS_MAX = 2_000;
export const ENTRIES_MAX = 500;
/** Where claims, handoffs and the person's comments stop too. Finishing a task always works. */
export const ENTRIES_HARD_MAX = 600;
/** Decisions and constraints in force at once: what a resuming agent is sent has to stay readable. */
export const STANDING_MAX = 40;
/** A claim lasts this long after its holder's last sign of life. */
export const LEASE_MS = 30 * 60 * 1000;
/** Log text returned at once, about 6,000 tokens. */
const LOG_PAGE_CHARS = 24_000;
/** Clients cut long tool calls off, many at 60 seconds. */
export const WAIT_MAX_SEC = 50;
const WAIT_POLL_MS = 2_000;

export const TASK_ACTIONS = ['note', 'progress', 'blocked', 'handoff', 'done', 'cancel', 'reopen', 'answer'] as const;
export const TASK_KINDS = ['work', 'question', 'decision'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
/** As `for_agent`: only a person can answer it or do it, so it is on their list and no agent's. */
export const FOR_PERSON = 'user';
export const SAID_MAX = 4_000;
export type TaskAction = (typeof TASK_ACTIONS)[number];
const FINISHED: TaskStatus[] = ['done', 'cancelled'];

/** A message for whoever made the call. */
export class AgentTaskError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** Who is acting: an agent on a connection, or the person in the web app, who needs no claim. */
export type Actor =
  | { kind: 'agent'; name: string; connection: string; connectionId: string }
  | { kind: 'person'; name: string };

export interface Request {
  /** Made up by the caller, so a retry after a lost reply is answered, not repeated. */
  id?: string;
  /** Sends the event a change wrote straight away. Without it, the hourly sweep does. */
  notify?: (event: TicketEventRow) => Promise<unknown>;
}

// ── Reading input ───────────────────────────────────────────────────────────

const SECRET = /(?:password|passcode|secret|api[_ -]?key|access[_ -]?token)\s*[:=]\s*\S|bearer\s+[\w.~+/-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;

export function text(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new AgentTaskError(`${field} must be text`);
  if ([...value.trim()].length > max) {
    throw new AgentTaskError(`${field} is too long: the limit is ${max.toLocaleString('en-US')} characters. Put long material in a note and pass its id in refs.`);
  }
  const clean = cleanText(value, max);
  if (SECRET.test(clean)) throw new AgentTaskError(`${field} looks like it contains a password, key or token. Other agents read this, so leave the secret out and say where it is kept.`);
  return clean;
}

export function line(value: unknown, field: string, max: number): string {
  return text(typeof value === 'string' ? value.replace(/\s+/g, ' ') : value, field, max);
}

/** Where the ticket is in another system. The address is shown as a link, so only https. */
export function linkArg(value: unknown): TicketLink | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new AgentTaskError('link must be {system, key, url}');
  const given = value as Record<string, unknown>;
  const system = line(given.system, 'link.system', 40).toLowerCase();
  const key = line(given.key, 'link.key', 200);
  const url = line(given.url, 'link.url', 2_000) || null;
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(system) || !key) throw new AgentTaskError('link needs system, a short name such as "linear" or "github", and key, the ticket\'s id there, such as "ENG-12".');
  if (url && !/^https:\/\/[^\s/]+/i.test(url)) throw new AgentTaskError('link.url must be an https address');
  return { system, key, url };
}

/** A person's own words. `recorded_by` is the agent that wrote them down: without it, the person typed them here. */
export interface Said {
  words: string;
  by: string;
  at: string;
  source?: string;
  recorded_by?: string;
}

async function saidArg(db: Db, userId: string, actor: Actor, value: unknown, now: number): Promise<Said | null> {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new AgentTaskError('said must be {words, source, at}');
  const given = value as Record<string, unknown>;
  const words = text(given.words, 'said.words', SAID_MAX);
  if (!words) throw new AgentTaskError('said.words is required: what the user said, word for word.');
  const source = line(given.source, 'said.source', 500);
  const at = given.at === undefined || given.at === null ? now : Date.parse(line(given.at, 'said.at', 40));
  if (Number.isNaN(at) || at > now + 24 * 60 * 60 * 1000) throw new AgentTaskError('said.at must be the date and time it was said, such as 2027-01-15T09:30:00Z, and not in the future');
  const base = { words, at: iso(at), ...(source ? { source } : {}) };
  if (actor.kind === 'person') return { ...base, by: actor.name };
  const [user] = await db.select({ name: schema.users.displayName }).from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  return { ...base, by: line(user?.name?.slice(0, AGENT_MAX), 'name', AGENT_MAX) || 'The user', recorded_by: actor.name };
}

function parseSaid(json: string | null): Said | null {
  try {
    return json ? (JSON.parse(json) as Said) : null;
  } catch {
    return null;
  }
}

export function agentName(value: unknown): string {
  const name = line(value, 'agent', AGENT_MAX);
  if (!name) throw new AgentTaskError('agent is required: a short name for yourself that tells you apart from other agents, such as "Claude Code · api repo".');
  return name;
}

export function requestId(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(value)) {
    throw new AgentTaskError('request_id must be 8 to 128 letters, digits, dots, colons, dashes or underscores, such as a UUID.');
  }
  return value;
}

/** As much of a changed note's end as agent_context shows. */
const LATEST_CHARS = 600;
/** Ids D1 takes in one statement's bound values, with room for the others. */
const IDS_PER_QUERY = 50;

interface LibraryItem {
  id: string;
  title: string;
  kind: string;
  /** For what an agent or the person can rewrite: a note, with the end of it, where additions go. */
  editedAt?: number;
  latest?: string | null;
}

/** The user's own items among `ids`, deleted ones left out. */
export async function libraryItems(db: Db, userId: string, ids: string[]): Promise<LibraryItem[]> {
  const { captures, meetings, dictations } = schema;
  const found: LibraryItem[] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_QUERY) {
    const some = ids.slice(i, i + IDS_PER_QUERY);
    const [c, m, d] = await Promise.all([
      db.select({ id: captures.id, title: captures.title, kind: captures.kind, updatedAt: captures.updatedAt, latest: sql<string | null>`CASE WHEN ${captures.kind} = 'note' THEN CASE WHEN length(${captures.transcript}) > ${sql.raw(String(LATEST_CHARS))} THEN '…' ELSE '' END || substr(${captures.transcript}, -${sql.raw(String(LATEST_CHARS))}) END` }).from(captures).where(and(eq(captures.userId, userId), isNull(captures.deletedAt), inArray(captures.id, some))),
      db.select({ id: meetings.id, title: meetings.title }).from(meetings).where(and(eq(meetings.userId, userId), isNull(meetings.deletedAt), inArray(meetings.id, some))),
      db.select({ id: dictations.id, title: dictations.title }).from(dictations).where(and(eq(dictations.userId, userId), isNull(dictations.deletedAt), inArray(dictations.id, some))),
    ]);
    found.push(
      ...c.map((row) => ({ id: row.id, title: row.title, kind: row.kind, ...(row.kind === 'note' ? { editedAt: row.updatedAt, latest: row.latest } : {}) })),
      ...m.map((row) => ({ id: row.id, title: row.title, kind: 'meeting' })),
      ...d.map((row) => ({ id: row.id, title: row.title ?? 'Dictation', kind: 'dictation' })),
    );
  }
  return found;
}

/** Ids of the user's own library items, checked so an agent never follows a dead or made-up link. */
export async function refsArg(db: Db, userId: string, value: unknown): Promise<string[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((ref) => typeof ref !== 'string')) throw new AgentTaskError('refs must be a list of item ids');
  const refs = [...new Set(value as string[])];
  if (refs.length > REFS_MAX) throw new AgentTaskError(`at most ${REFS_MAX} refs`);
  if (!refs.length) return [];
  const found = (await libraryItems(db, userId, refs)).map((item) => item.id);
  const missing = refs.filter((ref) => !found.includes(ref));
  if (missing.length) throw new AgentTaskError(`No library item has the id ${missing.join(', ')}. Pass ids that save_note, search or recent returned.`, 404);
  return refs;
}

/** The parts of an entry the next agent must not miss. `retire` names earlier ones that no longer hold. */
interface Facts {
  decisions: string[];
  constraints: string[];
  next_steps: string[];
  retire: string[];
}

function factList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new AgentTaskError(`${field} must be a list of short texts`);
  if (value.length > FACTS_MAX) throw new AgentTaskError(`at most ${FACTS_MAX} ${field} at a time`);
  return [...new Set(value.map((item) => line(item, `each of ${field}`, FACT_MAX_CHARS)).filter(Boolean))];
}

export interface FactInput {
  decisions?: unknown;
  constraints?: unknown;
  nextSteps?: unknown;
  retire?: unknown;
}

function factsArg(input: FactInput): Facts | null {
  const facts = {
    decisions: factList(input.decisions, 'decisions'),
    constraints: factList(input.constraints, 'constraints'),
    next_steps: factList(input.nextSteps, 'next_steps'),
    retire: factList(input.retire, 'retire'),
  };
  return Object.values(facts).some((list) => list.length) ? facts : null;
}

function parseFacts(json: string | null): Facts | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as Partial<Record<keyof Facts, unknown>>;
    const list = (name: keyof Facts) => {
      const items = value[name];
      return Array.isArray(items) ? items.filter((item): item is string => typeof item === 'string') : [];
    };
    return { decisions: list('decisions'), constraints: list('constraints'), next_steps: list('next_steps'), retire: list('retire') };
  } catch {
    return null;
  }
}

// ── Showing tasks ───────────────────────────────────────────────────────────

export const iso = (ms: number) => new Date(ms).toISOString();
const forPerson = (row: Pick<TaskRow, 'forAgent'>) => row.forAgent?.toLowerCase() === FOR_PERSON;
const claimable = (row: TaskRow, now: number) => !forPerson(row) && !FINISHED.includes(row.status) && (!row.claimId || (row.leaseUntil ?? 0) <= now);

function summary(row: TaskRow, project: string | null, now: number, replacedBy?: string) {
  const said = parseSaid(row.saidJson);
  return {
    id: row.id,
    ...(row.kind === 'work' ? {} : { kind: row.kind }),
    title: row.title,
    status: row.status,
    project,
    // The project's other people read this one, and may take it.
    ...(row.shared && row.folderId ? { shared_in_project: true as const } : {}),
    workspace: row.workspace,
    for_agent: row.forAgent,
    created_by: row.createdBy,
    holder: row.holder,
    ...(row.leaseUntil && row.claimId ? { claim_expires_at: iso(row.leaseUntil) } : {}),
    /** Free, or its holder went quiet long enough for the claim to lapse. */
    claimable: claimable(row, now),
    ...(row.parentId ? { parent_id: row.parentId } : {}),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
    url: ticketUrl(row.id),
    ...(row.linkKey ? { link: linkOf(row) } : {}),
    ...(said ? { said } : {}),
    ...(row.replaces ? { replaces: row.replaces } : {}),
    // It no longer holds.
    ...(replacedBy ? { replaced_by: replacedBy } : {}),
  };
}
export type TaskSummary = ReturnType<typeof summary>;

export function parseRefs(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((ref): ref is string => typeof ref === 'string') : [];
  } catch {
    return [];
  }
}

export interface TaskRef {
  id: string;
  /** Null once the item was deleted. */
  title: string | null;
  kind: string | null;
  /** When the item was last edited, given only if that was after it was linked: the entry may describe an older version of it. */
  changed_at?: string;
  /** With changed_at: the note as it is now, or its end after a … when it is longer. */
  latest?: string;
}

/** Entries as shown, each ref with its item's title, so a reader can tell which are worth opening. `facts` is every fact the task's log holds. */
async function shownEntries(db: Db, userId: string, found: EntryRow[], facts: FactRow[] = [], finished = false) {
  const rows = await withAuthors(db, userId, found);
  const live = new Set(currentFacts(facts).map((fact) => fact.id));
  const planSeq = currentPlan(facts, finished)?.seq;
  const ids = [...new Set(rows.flatMap((row) => parseRefs(row.refsJson)))];
  const items = new Map((await libraryItems(db, userId, ids)).map((item) => [item.id, item]));
  return rows.map((row) => shownEntry(row, parseRefs(row.refsJson).map((id) => shownRef(id, items.get(id), row.createdAt)), shownFacts(row, live, planSeq)));
}

function shownRef(id: string, item: LibraryItem | undefined, linkedAt: number): TaskRef {
  if (!item) return { id, title: null, kind: null };
  return { id, title: item.title, kind: item.kind, ...(item.editedAt && item.editedAt > linkedAt ? { changed_at: iso(item.editedAt), ...(item.latest ? { latest: item.latest } : {}) } : {}) };
}

/** What an entry recorded, with whatever later entries put aside named as such: a reader of old history must not follow it. */
function shownFacts(row: EntryRow, live: Set<string>, planSeq: number | undefined) {
  const facts = parseFacts(row.factsJson);
  if (!facts) return {};
  const holds = (kind: 'd' | 'c') => (_text: string, i: number) => live.has(`${row.seq}.${kind}${i + 1}`);
  const current = row.seq === planSeq;
  const shown = {
    decisions: facts.decisions.filter(holds('d')),
    constraints: facts.constraints.filter(holds('c')),
    next_steps: current ? facts.next_steps : [],
    superseded: [
      ...facts.decisions.filter((words, i) => !holds('d')(words, i)),
      ...facts.constraints.filter((words, i) => !holds('c')(words, i)),
    ],
    // Done, replaced or dropped with the task, and nobody recorded which: so not called wrong either.
    past_next_steps: current ? [] : facts.next_steps,
  };
  return Object.fromEntries(Object.entries(shown).filter(([, list]) => list.length)) as Partial<typeof shown>;
}

function shownEntry(row: Signed<EntryRow>, refs: TaskRef[], facts: ReturnType<typeof shownFacts>) {
  return {
    seq: row.seq,
    kind: row.kind,
    agent: row.agent,
    ...signature(row),
    at: iso(row.createdAt),
    text: row.text,
    ...(refs.length ? { refs } : {}),
    ...facts,
  };
}
export type TaskEntry = ReturnType<typeof shownEntry>;

type Signed<T> = T & { teammate?: string };

/** Names the teammate behind each entry that is not the viewer's own. */
async function withAuthors<T extends { authorId: string | null }>(db: Db, viewerId: string, rows: T[]): Promise<Signed<T>[]> {
  const names = await teammateNames(db, viewerId, rows.map((row) => row.authorId));
  return names.size ? rows.map((row) => ({ ...row, teammate: names.get(row.authorId ?? '') })) : rows;
}

/** `person` is only ever the user themselves: what a teammate says is not their word. */
const signature = (row: Signed<Pick<EntryRow, 'connection'>>): { teammate?: string; person?: true; connection?: string } => ({
  ...(row.teammate ? { teammate: row.teammate } : row.connection === null ? { person: true as const } : {}),
  ...(row.connection === null ? {} : { connection: row.connection }),
});

async function projectNames(db: Db, rows: { folderId: string | null }[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((row) => row.folderId ?? []))];
  if (!ids.length) return new Map();
  const found = await db.select({ id: schema.folders.id, name: schema.folders.name }).from(schema.folders).where(inArray(schema.folders.id, ids));
  return new Map(found.map((row) => [row.id, row.name]));
}

async function summaries(db: Db, rows: TaskRow[], now: number): Promise<TaskSummary[]> {
  const settled = rows.filter((row) => row.saidJson).map((row) => row.id);
  const [names, later] = await Promise.all([
    projectNames(db, rows),
    settled.length ? db.select({ id: t.id, replaces: t.replaces }).from(t).where(inArray(t.replaces, settled)) : [],
  ]);
  const replacedBy = new Map(later.map((row) => [row.replaces, row.id]));
  return rows.map((row) => summary(row, names.get(row.folderId ?? '') ?? null, now, replacedBy.get(row.id)));
}

export async function readTask(db: Db, userId: string, id: string): Promise<TaskRow> {
  const [row] = await db.select().from(t).where(and(eq(t.id, id), readable(t, userId))).limit(1);
  if (!row) throw new AgentTaskError(`No ticket has the id "${id}". Find it with find_tickets.`, 404);
  return row;
}

/** A task to change. Someone else's needs more than leave to look. */
async function changeableTask(db: Db, userId: string, id: string): Promise<TaskRow> {
  const row = await readTask(db, userId, id);
  if (row.userId !== userId && !(await projectAccess(db, userId, row.folderId))?.shares) throw new AgentTaskError(VIEW_ONLY, 403);
  return row;
}

type FactRow = Signed<Pick<EntryRow, 'seq' | 'kind' | 'agent' | 'authorId' | 'connection' | 'createdAt' | 'factsJson'>>;

/** Every entry of a task that says something to keep, oldest first. */
async function factRows(db: Db, userId: string, taskId: string): Promise<FactRow[]> {
  const rows = await db
    .select({ seq: e.seq, kind: e.kind, agent: e.agent, authorId: e.authorId, connection: e.connection, createdAt: e.createdAt, factsJson: e.factsJson })
    .from(e)
    .where(and(eq(e.taskId, taskId), isNotNull(e.factsJson)))
    .orderBy(asc(e.seq));
  return withAuthors(db, userId, rows);
}

const by = (row: Signed<Pick<EntryRow, 'agent' | 'connection'>>) => ({ by: row.agent, ...signature(row) });

/** The decisions and constraints still in force. An id names the entry it came from: "4.d1" is entry 4's first decision. */
function currentFacts(rows: FactRow[]) {
  const live = new Map<string, { id: string; kind: 'decision' | 'constraint'; text: string; by: string; person?: true; teammate?: string; connection?: string; at: string }>();
  for (const row of rows) {
    const facts = parseFacts(row.factsJson);
    if (!facts) continue;
    for (const id of facts.retire) live.delete(id);
    const add = (kind: 'decision' | 'constraint', texts: string[]) =>
      texts.forEach((words, i) => {
        const id = `${row.seq}.${kind[0]}${i + 1}`;
        live.set(id, { id, kind, text: words, ...by(row), at: iso(row.createdAt) });
      });
    add('decision', facts.decisions);
    add('constraint', facts.constraints);
  }
  return [...live.values()];
}

/** Next steps are a plan, so the newest list replaces the one before. Finishing the task ends its plan, except for steps left for later in that very entry. */
function currentPlan(rows: FactRow[], finished: boolean) {
  const newest = rows.filter((row) => parseFacts(row.factsJson)?.next_steps.length).at(-1);
  return newest && finished && newest.kind !== 'done' && newest.kind !== 'cancelled' ? undefined : newest;
}

/** What a task's log adds up to now: what was decided, what limits the work, and what comes next, each with who said so and when. */
function standing(rows: FactRow[], finished: boolean) {
  const facts = currentFacts(rows);
  const of = (kind: 'decision' | 'constraint') => facts.filter((fact) => fact.kind === kind).map(({ kind: _kind, ...fact }) => fact);
  const planned = currentPlan(rows, finished);
  return {
    decisions: of('decision'),
    constraints: of('constraint'),
    next_steps: planned ? { steps: parseFacts(planned.factsJson)?.next_steps ?? [], ...by(planned), at: iso(planned.createdAt), seq: planned.seq } : null,
  };
}

/** As SQLite's lower(), which leaves everything but A to Z alone: both sides of a comparison have to agree. */
export const sqlLower = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** The words of a question worth looking for in a task. */
function searchWords(query: string): string[] {
  const words = sqlLower(query).match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(words)].filter((word) => !/^(the|how|that|what|and|from|with|our|did|for|who|this|are|about|was|can|have|has|does|all|you|will|task|tasks)$/.test(word)).slice(0, 8);
}

/** instr, not LIKE: D1 refuses a LIKE pattern over 50 bytes. */
const mentions = (word: string) => sql`(instr(lower(${t.title}), ${word}) > 0 OR instr(lower(${t.brief}), ${word}) > 0 OR instr(lower(coalesce(json_extract(${t.saidJson}, '$.words'), '')), ${word}) > 0)`;
/** Not left for a person. */
const noPerson = or(isNull(t.forAgent), sql`lower(${t.forAgent}) <> ${FOR_PERSON}`);
/** Settled in a person's words, and nothing has taken its place. */
const inForce = (db: Db) => and(isNotNull(t.saidJson), eq(t.status, 'done'), notExists(db.select({ id: other.id }).from(other).where(eq(other.replaces, t.id))));

export interface ListFilter {
  /** `decision` is all that a person settled, answers to questions included, and only what still holds unless status is all. */
  kind?: unknown;
  status?: unknown;
  query?: unknown;
  forAgent?: unknown;
  /** A project, or null for what has none. */
  folderId?: string | null;
  parentId?: unknown;
  /** Only the one linked to this ticket of another system. */
  linkSystem?: unknown;
  linkKey?: unknown;
  limit?: unknown;
}

export async function listTasks(db: Db, userId: string, filter: ListFilter, now = Date.now()) {
  const kind = filter.kind === undefined || filter.kind === null ? null : TASK_KINDS.find((name) => name === filter.kind);
  if (kind === undefined) throw new AgentTaskError(`kind must be ${TASK_KINDS.join(', ')}`);
  const decided = kind === 'decision';
  const status = filter.status ?? (decided ? 'in force' : 'unfinished');
  const limit = Math.max(1, Math.min(Math.trunc(Number(filter.limit)) || 20, LIST_MAX));
  const forAgent = sqlLower(line(filter.forAgent, 'for_agent', AGENT_MAX));
  const words = searchWords(line(filter.query, 'query', 200));
  const linkSystem = line(filter.linkSystem, 'link_system', 40).toLowerCase();
  const linkKey = line(filter.linkKey, 'link_key', 200);
  let state: SQL | undefined;
  if (decided) state = status === 'all' ? isNotNull(t.saidJson) : inForce(db);
  else if (status === 'unfinished') state = inArray(t.status, ['open', 'working', 'blocked']);
  else if (status === 'claimable') state = and(noPerson,inArray(t.status, ['open', 'working', 'blocked']), or(isNull(t.claimId), lt(t.leaseUntil, now + 1)));
  else if (status === 'finished') state = inArray(t.status, FINISHED);
  else if (status !== 'all') throw new AgentTaskError('status must be unfinished, claimable, finished or all');
  const rows = await db
    .select()
    .from(t)
    .where(
      and(
        readable(t, userId),
        state,
        kind && !decided ? eq(t.kind, kind) : undefined,
        filter.folderId === null ? isNull(t.folderId) : filter.folderId ? eq(t.folderId, filter.folderId) : undefined,
        typeof filter.parentId === 'string' && filter.parentId ? eq(t.parentId, filter.parentId) : undefined,
        linkSystem ? eq(t.linkSystem, linkSystem) : undefined,
        linkKey ? eq(t.linkKey, linkKey) : undefined,
        // Meant for that agent, or for nobody in particular.
        forAgent ? or(isNull(t.forAgent), sql`lower(${t.forAgent}) = ${forAgent}`) : undefined,
        ...words.map(mentions),
      ),
    )
    .orderBy(desc(t.updatedAt), desc(t.id))
    .limit(limit + 1);
  return { tasks: await summaries(db, rows.slice(0, limit), now), more: rows.length > limit };
}

const ALREADY_SAID = 5;

/** What people have already settled that shares at least two words with a title, so nobody is asked twice. */
export async function alreadySaid(db: Db, userId: string, title: string, except: string, now = Date.now()) {
  const words = searchWords(title);
  if (words.length < 2) return [];
  const hits = sql.join(words.map((word) => sql`(CASE WHEN ${mentions(word)} THEN 1 ELSE 0 END)`), sql` + `);
  const rows = await db.select().from(t).where(and(readable(t, userId), inForce(db), ne(t.id, except), sql`(${hits}) >= 2`)).orderBy(desc(sql`(${hits})`), desc(t.updatedAt)).limit(ALREADY_SAID);
  return (await summaries(db, rows, now)).map(({ id, title: about, project, said }) => ({ id, title: about, project, said }));
}

const DAY_MS = 24 * 60 * 60 * 1000;
const OVERVIEW_ROWS = 20;
const REASON_CHARS = 300;

/**
 * Every project's tasks at a glance, for someone with many agents at work: what only a person can answer or do, what is stuck and on what, who is on
 * what, whose holder went quiet, what nobody has taken, and what finished in the last day.
 */
type Group = 'needs_you' | 'blocked' | 'quiet' | 'working' | 'open' | 'closed';
export async function taskOverview(db: Db, userId: string, now = Date.now()) {
  const held = sql`(${t.claimId} IS NOT NULL AND ${t.leaseUntil} > ${now})`;
  const group = sql<Group>`CASE WHEN ${t.status} IN ('done', 'cancelled') THEN 'closed' WHEN lower(${t.forAgent}) = ${FOR_PERSON} THEN 'needs_you' WHEN ${t.status} = 'blocked' THEN 'blocked'
    WHEN ${t.status} = 'open' THEN 'open' WHEN ${held} THEN 'working' ELSE 'quiet' END`;
  // A decision is a record, not work that finished.
  const mine = and(readable(t, userId), ne(t.kind, 'decision'), or(inArray(t.status, ['open', 'working', 'blocked']), gt(t.updatedAt, now - DAY_MS)));
  const pick = async (name: Group) => {
    const rows = await db.select().from(t).where(and(mine, sql`${group} = ${name}`)).orderBy(desc(t.updatedAt), desc(t.id)).limit(OVERVIEW_ROWS);
    return summaries(db, rows, now);
  };
  const [counts, needsYou, blocked, working, quiet, open, closed] = await Promise.all([
    db.select({ folderId: t.folderId, group, n: sql<number>`count(*)` }).from(t).where(mine).groupBy(t.folderId, group),
    pick('needs_you'),
    pick('blocked'),
    pick('working'),
    pick('quiet'),
    pick('open'),
    pick('closed'),
  ]);
  const ids = blocked.map((task) => task.id);
  // The newest reason is what it waits on now.
  const reasons = ids.length
    ? await db.select({ id: e.taskId, text: e.text }).from(e).where(and(inArray(e.taskId, ids), eq(e.kind, 'blocked'))).orderBy(asc(e.seq))
    : [];
  const waitingOn = new Map(reasons.map((entry) => [entry.id, entry.text.slice(0, REASON_CHARS)]));
  const names = await projectNames(db, counts);
  const projects = new Map<string | null, { project_id: string | null; project: string | null; needs_you: number; blocked: number; working: number; quiet: number; open: number; closed: number }>();
  for (const row of counts) {
    const one = projects.get(row.folderId) ?? { project_id: row.folderId, project: names.get(row.folderId ?? '') ?? null, needs_you: 0, blocked: 0, working: 0, quiet: 0, open: 0, closed: 0 };
    one[row.group] = Number(row.n);
    projects.set(row.folderId, one);
  }
  return {
    projects: [...projects.values()].sort((a, b) => (a.project ?? '\uffff').localeCompare(b.project ?? '\uffff')),
    needs_you: needsYou,
    blocked: blocked.map((task) => ({ ...task, waiting_on: waitingOn.get(task.id) ?? null })),
    working,
    quiet,
    open,
    closed,
  };
}

/** Unfinished tasks a question is about, for agent_context: how an agent that never heard of a task runs into it. */
export async function relatedTasks(db: Db, userId: string, query: string, folderId?: string, now = Date.now()): Promise<TaskSummary[]> {
  const words = searchWords(query);
  if (!words.length) return [];
  const rows = await db
    .select()
    .from(t)
    .where(and(readable(t, userId), inArray(t.status, ['open', 'working', 'blocked']), folderId ? eq(t.folderId, folderId) : undefined, or(...words.map(mentions))))
    .orderBy(desc(sql.join(words.map((word) => sql`(CASE WHEN ${mentions(word)} THEN 1 ELSE 0 END)`), sql` + `)), desc(t.updatedAt))
    .limit(3);
  return summaries(db, rows, now);
}

/** The newest unfinished tasks, each with what agent-room.ts needs to tell whose they are and where they belong. */
export async function unfinishedTasks(db: Db, userId: string, now = Date.now()) {
  const rows = await db.select().from(t).where(and(readable(t, userId), inArray(t.status, ['open', 'working', 'blocked']))).orderBy(desc(t.updatedAt), desc(t.id)).limit(OPEN_TASKS_MAX);
  const shown = await summaries(db, rows, now);
  return rows.map((row, i) => ({ folderId: row.folderId, holderConnectionId: row.holderConnectionId, task: shown[i] }));
}

/** As many entries as fit one page, taken from the front of `rows`. Always at least one. */
function page(rows: EntryRow[]): EntryRow[] {
  let chars = 0;
  const kept: EntryRow[] = [];
  for (const row of rows) {
    chars += row.text.length + (row.factsJson?.length ?? 0);
    if (kept.length && chars > LOG_PAGE_CHARS) break;
    kept.push(row);
  }
  return kept;
}

export interface ReadOptions {
  /** Only entries after this seq, oldest first. */
  after?: number;
  /** Only entries before this seq: the page before the one just read. */
  before?: number;
}

export async function getTask(db: Db, userId: string, id: string, options: ReadOptions = {}, now = Date.now()) {
  const row = await readTask(db, userId, id);
  const log = and(eq(e.taskId, row.id), lt(e.seq, row.seq + 1));
  const following = options.after !== undefined;
  const found = following
    ? await db.select().from(e).where(and(log, gt(e.seq, options.after ?? 0))).orderBy(asc(e.seq)).limit(LIST_MAX)
    : await db.select().from(e).where(and(log, options.before ? lt(e.seq, options.before) : undefined)).orderBy(desc(e.seq)).limit(LIST_MAX);
  const kept = page(found);
  if (!following) kept.reverse();
  const subtasks = await db.select().from(t).where(and(readable(t, userId), eq(t.parentId, row.id))).orderBy(asc(t.createdAt), asc(t.id)).limit(LIST_MAX);
  const [[task], facts] = await Promise.all([summaries(db, [row], now), factRows(db, userId, row.id)]);
  const cursor = kept.length ? kept[kept.length - 1].seq : (options.after ?? row.seq);
  return {
    ...task,
    brief: row.brief,
    // Only its owner can delete it.
    ...(row.userId === userId ? {} : { created_by_teammate: true as const }),
    ...(following ? {} : standing(facts, FINISHED.includes(row.status))),
    log: await shownEntries(db, userId, kept, facts, FINISHED.includes(row.status)),
    // Where to go on from: pass it as `after` to read, or wait for, what comes next.
    cursor,
    ...(following && cursor < row.seq ? { more_after: true } : {}),
    ...(!following && kept.length && kept[0].seq > 1 ? { earlier_before: kept[0].seq } : {}),
    subtasks: await summaries(db, subtasks, now),
  };
}
export type TaskDetail = Awaited<ReturnType<typeof getTask>>;

export interface WaitOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Holds the call until the task's log moves past `after`, up to `waitSec`. Returns the task either way. */
export async function waitForTask(db: Db, userId: string, id: string, after: number, waitSec: number, options: WaitOptions = {}) {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + Math.max(0, Math.min(waitSec, WAIT_MAX_SEC)) * 1000;
  for (;;) {
    const { seq } = await readTask(db, userId, id);
    const left = deadline - now();
    if (seq > after || left <= 0) return { ...(await getTask(db, userId, id, { after }, now())), changed: seq > after };
    await sleep(Math.min(WAIT_POLL_MS, left));
  }
}

// ── Picking work up again ───────────────────────────────────────────────────

/** How long a finished task is still worth telling its agent about. */
const FINISHED_NEWS_MS = 7 * 24 * 60 * 60 * 1000;
const CARD_BRIEF_CHARS = 4_000;
const CARD_ENTRY_CHARS = 600;
const CARD_ENTRIES = 5;
const CHOICES = 5;

const clip = (value: string, max: number) => ([...value].length > max ? `${[...value].slice(0, max - 1).join('')}…` : value);
/** "github.com/acme/api.git", "~/code/api" and "api" are the same place to the agents in it. */
export const placeName = (value: string) => value.toLowerCase().replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)?.replace(/\.git$/, '').trim() ?? '';

export interface ResumeInput {
  id?: unknown;
  topic?: unknown;
  workspace?: unknown;
  agent?: unknown;
  folderId?: string;
  connectionId: string;
}

/**
 * Finds the task an agent was on when all it still has is what its user said,
 * where it is running, or nothing. It answers with one task only when one
 * fits better than every other; between equals it lists them, because an
 * agent sent off on the wrong task is worse than one that asks.
 */
export async function resumeWork(db: Db, userId: string, input: ResumeInput, now = Date.now()) {
  const id = line(input.id, 'id', 64);
  const agent = line(input.agent, 'agent', AGENT_MAX).toLowerCase();
  const as_of = iso(now);
  if (id) return { as_of, match: 'one' as const, task: await resumeCard(db, userId, await readTask(db, userId, id), input.connectionId, agent, now) };

  const words = searchWords(line(input.topic, 'topic', 200));
  const place = placeName(line(input.workspace, 'workspace', WORKSPACE_MAX));
  // Words count where they appear in the log too: a topic is often what was found, not what was asked.
  const hits = words.length
    ? sql.join(
        words.map((word) => sql`(CASE WHEN ${mentions(word)} OR EXISTS (SELECT 1 FROM agent_task_entries x WHERE x.task_id = ${t.id} AND instr(lower(x.text || coalesce(x.facts_json, '')), ${word}) > 0) THEN 1 ELSE 0 END)`),
        sql` + `,
      )
    : sql`0`;
  // Named in full: Drizzle drops the table name from a column here, and a bare "id" would be the entry's.
  const wrote = (condition: SQL) => sql<number>`EXISTS (SELECT 1 FROM agent_task_entries x WHERE x.task_id = agent_tasks.id AND x.kind <> 'subtask' AND ${condition})`;
  const rows = await db
    .select({
      id: t.id,
      title: t.title,
      status: t.status,
      workspace: t.workspace,
      holder: t.holder,
      holderConnectionId: t.holderConnectionId,
      parentId: t.parentId,
      updatedAt: t.updatedAt,
      hits: sql<number>`${hits}`,
      wroteHere: wrote(sql`x.connection_id = ${input.connectionId}`),
      wroteAsAgent: agent ? wrote(sql`x.connection_id IS NOT NULL AND lower(x.agent) = ${sqlLower(line(input.agent, 'agent', AGENT_MAX))}`) : sql<number>`0`,
    })
    .from(t)
    .where(
      and(
        readable(t, userId),
        ne(t.kind, 'decision'),
        input.folderId ? eq(t.folderId, input.folderId) : undefined,
        or(inArray(t.status, ['open', 'working', 'blocked']), gt(t.updatedAt, now - FINISHED_NEWS_MS)),
      ),
    )
    .orderBy(desc(t.updatedAt), desc(t.id))
    .limit(OPEN_TASKS_MAX * 2);

  const candidates = rows.flatMap((row) => {
    const named = agent !== '' && row.holder?.toLowerCase() === agent;
    const heldHere = row.holderConnectionId === input.connectionId;
    // Given a name, another name on the same connection is another agent.
    const own = heldHere && (named || !agent) ? 4 : named ? 3 : row.wroteAsAgent ? 2 : !agent && row.wroteHere ? 1 : 0;
    const here = place !== '' && row.workspace !== null && placeName(row.workspace) === place;
    if (place && row.workspace !== null && !here) return [];
    if (words.length ? row.hits * 2 < words.length : !own && !here) return [];
    const unfinished = !FINISHED.includes(row.status);
    // Someone else's finished work is history, not something to resume, unless it was asked for.
    if (!unfinished && !own && !words.length) return [];
    const why = [
      ...(own >= 3 ? ['held under your name or connection'] : own ? ['you wrote in its log'] : []),
      ...(row.hits ? [`matches ${row.hits} of ${words.length} topic words`] : []),
      ...(here ? ['same workspace'] : []),
    ].join('; ');
    return [{ row, why, rank: [row.hits, unfinished ? 1 : 0, own, here ? 1 : 0] }];
  });
  const compare = (a: number[], b: number[]) => a.map((value, i) => b[i] - value).find((difference) => difference !== 0) ?? 0;
  candidates.sort((a, b) => compare(a.rank, b.rank));
  const short = ({ row, why }: (typeof candidates)[number]) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    holder: row.holder,
    workspace: row.workspace,
    ...(row.parentId ? { parent_id: row.parentId } : {}),
    updated_at: iso(row.updatedAt),
    why,
  });
  const [first, second] = candidates;
  if (!first) return { as_of, match: 'none' as const };
  if (second && compare(first.rank, second.rank) === 0) {
    return {
      as_of,
      match: 'several' as const,
      choices: candidates.slice(0, CHOICES).map(short),
      ...(candidates.length > CHOICES ? { more: candidates.length - CHOICES } : {}),
      next: 'These fit equally well. If the conversation or your workspace settles which, call resume_work with its id; otherwise ask the user. Do not guess.',
    };
  }
  return {
    as_of,
    match: 'one' as const,
    why: first.why,
    task: await resumeCard(db, userId, await readTask(db, userId, first.row.id), input.connectionId, agent, now),
    ...(second ? { also_possible: candidates.slice(1, 4).map(short) } : {}),
  };
}

/** Everything an agent needs to carry on with a task it remembers nothing about, and no more. */
async function resumeCard(db: Db, userId: string, row: TaskRow, connectionId: string, agent: string, now: number) {
  const [[task], facts, log, linked, parts] = await Promise.all([
    summaries(db, [row], now),
    factRows(db, userId, row.id),
    db.select().from(e).where(and(eq(e.taskId, row.id), notInArray(e.kind, ['created', 'claimed']))).orderBy(desc(e.seq)).limit(CARD_ENTRIES),
    db.select().from(e).where(and(eq(e.taskId, row.id), ne(e.refsJson, '[]'))).orderBy(desc(e.seq)).limit(REFS_MAX),
    db.select().from(t).where(and(readable(t, userId), eq(t.parentId, row.id))).orderBy(asc(t.createdAt), asc(t.id)).limit(LIST_MAX),
  ]);
  const { next_steps, ...rest } = standing(facts, FINISHED.includes(row.status));
  const planSeq = next_steps?.seq ?? 0;
  const [later] = await db.select({ n: sql<number>`count(*)` }).from(e).where(and(eq(e.taskId, row.id), gt(e.seq, planSeq), notInArray(e.kind, ['created', 'claimed'])));
  const refs = new Map<string, TaskRef & { linked_by: string; linked_at: string }>();
  for (const entry of await shownEntries(db, userId, linked)) {
    for (const ref of entry.refs ?? []) if (!refs.has(ref.id) && refs.size < REFS_MAX) refs.set(ref.id, { ...ref, linked_by: entry.agent, linked_at: entry.at });
  }
  return {
    ...task,
    brief: clip(row.brief, CARD_BRIEF_CHARS),
    ...([...row.brief].length > CARD_BRIEF_CHARS ? { brief_cut: true } : {}),
    ...rest,
    // How far the log has moved on since the plan was written says how far to trust it.
    next_steps: next_steps ? { ...next_steps, entries_since: later?.n ?? 0 } : null,
    recent: (await withAuthors(db, userId, log)).reverse().map((entry) => ({ seq: entry.seq, kind: entry.kind, ...by(entry), at: iso(entry.createdAt), text: clip(entry.text, CARD_ENTRY_CHARS) })),
    refs: [...refs.values()],
    subtasks: parts.map((part) => ({ id: part.id, title: part.title, status: part.status, holder: part.holder })),
    cursor: row.seq,
    how_to_continue: howToContinue(row, connectionId, agent, now),
  };
}

function howToContinue(row: TaskRow, connectionId: string, agent: string, now: number): string {
  if (FINISHED.includes(row.status)) return `This is ${row.status}. There is nothing to carry on with unless the user wants more; then reopen it.`;
  if (!row.claimId) return 'Nobody holds this. Call claim_ticket before you work on it.';
  if (row.holderConnectionId === connectionId && (!agent || agent === row.holder?.toLowerCase())) {
    return (
      `Held on this connection as "${row.holder}". If your context was reset, or the user told you to carry on with this, take it as yours: call claim_ticket with id "${row.id}", agent "${row.holder}" and resume true. ` +
      'You get a new claim_id and the old one stops working, so a session still using it is stopped at its next update. With neither sign, ask the user first.'
    );
  }
  if (claimable(row, now)) return `${row.holder} went quiet, so its claim has lapsed. Call claim_ticket to take it over from here.`;
  return `${row.holder} is on this until ${row.leaseUntil ? iso(row.leaseUntil) : 'it lets go'}. Do not do the same work: add a note, or wait for news with get_ticket.`;
}

// ── Changing tasks ──────────────────────────────────────────────────────────

interface Entry {
  id: string;
  kind: EntryKind;
  text: string;
  refs: string[];
  facts?: Facts | null;
  actor: Actor;
  request: string | null;
  argsHash: string | null;
}

/** Copies an entry onto the task's log, if and only if the task's newest change is this entry's. */
function logStatement(db: Db, taskId: string, entry: Omit<Entry, 'actor'> & { agent: string; authorId: string; connection: string | null; connectionId: string | null }, now: number) {
  const lit = <T,>(value: T, name: string) => sql<T>`${value}`.as(name);
  return db.insert(e).select(
    db
      .select({
        id: lit(entry.id, 'id'),
        taskId: t.id,
        userId: t.userId,
        seq: t.seq,
        kind: lit(entry.kind, 'kind'),
        // As in the table's own order, which an INSERT … SELECT goes by.
        authorId: lit(entry.authorId, 'author_id'),
        agent: lit(entry.agent, 'agent'),
        connection: lit(entry.connection, 'connection'),
        connectionId: lit(entry.connectionId, 'connection_id'),
        text: lit(entry.text, 'text'),
        refsJson: lit(JSON.stringify(entry.refs), 'refs_json'),
        factsJson: lit(entry.facts ? JSON.stringify(entry.facts) : null, 'facts_json'),
        requestId: lit(entry.request, 'request_id'),
        argsHash: lit(entry.argsHash, 'args_hash'),
        createdAt: lit(now, 'created_at'),
      })
      .from(t)
      .where(and(eq(t.id, taskId), eq(t.lastEntryId, entry.id))),
  );
}

/** Sends what a change wrote for other systems, now that it landed. */
async function tell(event: ReturnType<typeof ticketEvent>, { notify }: Request) {
  if (!notify) return;
  try {
    for (const row of await event.sent()) await notify(row);
  } catch (error) {
    // The change is saved, so the caller must not hear that it failed. The hourly sweep sends what is left.
    reportError('ticket events not sent', error);
  }
}

const byline = (actor: Actor, authorId: string) =>
  actor.kind === 'agent'
    ? { agent: actor.name, authorId, connection: actor.connection, connectionId: actor.connectionId }
    : { agent: actor.name, authorId, connection: null, connectionId: null };

/** The entry an earlier call with this request_id wrote, or null. Refuses an id reused for something else. */
async function earlier(db: Db, userId: string, actor: Actor, request: string | null, argsHash: string | null): Promise<EntryRow | null> {
  if (!request || actor.kind !== 'agent') return null;
  const [row] = await db.select().from(e).where(and(sql`${e.userId} IN ${circle(userId)}`, eq(e.connectionId, actor.connectionId), eq(e.requestId, request))).limit(1);
  if (row && row.argsHash !== argsHash) {
    throw new AgentTaskError('That request_id was already used for a different call, so nothing was written. Use a new request_id for each new change.', 409);
  }
  return row ?? null;
}

/** Runs a write; if it failed because the same request landed at the same moment, answers from that one. */
async function once<T>(db: Db, userId: string, actor: Actor, request: string | null, args: unknown, write: (argsHash: string | null) => Promise<T>, replay: (entry: EntryRow) => Promise<T>) {
  const argsHash = request ? await sha256Hex(JSON.stringify(args)) : null;
  const before = await earlier(db, userId, actor, request, argsHash);
  if (before) return { ...(await replay(before)), replayed: true };
  try {
    return await write(argsHash);
  } catch (error) {
    const landed = await earlier(db, userId, actor, request, argsHash);
    if (landed) return { ...(await replay(landed)), replayed: true };
    throw error;
  }
}

export interface NewTask extends FactInput {
  kind?: unknown;
  /** For a decision: the person's exact words. */
  said?: unknown;
  /** For a decision: the one it takes the place of. */
  replaces?: unknown;
  title: unknown;
  brief: unknown;
  workspace?: unknown;
  forAgent?: unknown;
  folderId?: string | null;
  parentId?: unknown;
  refs?: unknown;
  /** The ticket this is in another system. One that is already here is given back instead of made twice. */
  link?: unknown;
  /** Start on it straight away, so no other agent does. */
  claim?: boolean;
  /** Runs once the call is known to be valid and new, before anything is written: where a caller counts it. */
  admit?: () => Promise<void>;
}

export async function createTask(db: Db, userId: string, actor: Actor, input: NewTask, request: Request = {}, now = Date.now()) {
  const title = line(input.title, 'title', TITLE_MAX);
  const brief = text(input.brief, 'brief', BRIEF_MAX);
  if (!title) throw new AgentTaskError('title is required');
  if (!brief) throw new AgentTaskError('brief is required: the goal, what is already known, and what finished looks like, for an agent that has seen none of this conversation.');
  const forAgent = line(input.forAgent, 'for_agent', AGENT_MAX) || null;
  const parentId = line(input.parentId, 'parent_id', 64) || null;
  const workspace = line(input.workspace, 'workspace', WORKSPACE_MAX) || null;
  const facts = factsArg(input);
  const claim = input.claim === true;
  const link = linkArg(input.link);
  const kind = TASK_KINDS.find((name) => name === (input.kind ?? 'work'));
  if (!kind) throw new AgentTaskError(`kind must be ${TASK_KINDS.join(', ')}`);
  const decision = kind === 'decision';
  const said = await saidArg(db, userId, actor, input.said, now);
  const replaces = line(input.replaces, 'replaces', 64) || null;
  if (decision && !said) throw new AgentTaskError('A decision needs said: the user\'s exact words. Your own choices about the work go in decisions on its ticket.');
  if (!decision && (said || replaces)) throw new AgentTaskError('said and replaces go with kind decision. To settle a question, use update_ticket with action answer.');
  if (decision && (claim || forAgent)) throw new AgentTaskError('A decision is a record, so nobody claims it. Open a ticket for the work that follows from it.');
  const key = requestId(request.id);
  const args = ['create', actor.name, title, brief, workspace, forAgent, parentId, input.folderId ?? null, input.refs ?? null, facts, claim, ...(link ? [link] : []), ...(kind === 'work' ? [] : [kind, input.said ?? null, replaces])];
  const linked = async () => {
    if (!link) return null;
    const [row] = await db.select({ id: t.id }).from(t).where(and(readable(t, userId), eq(t.linkSystem, link.system), eq(t.linkKey, link.key))).orderBy(sql`${t.userId} <> ${userId}`, asc(t.createdAt)).limit(1);
    return row ? { ...(await getTask(db, userId, row.id, {}, now)), existing: true as const } : null;
  };

  const answer = async (id: string, entryId: string) => {
    const task = await getTask(db, userId, id, {}, now);
    const row = await readTask(db, userId, id);
    return { ...task, ...(claim && row.claimId === entryId ? { claim_id: entryId } : {}) };
  };
  return once(db, userId, actor, key, args, async (argsHash) => {
    const there = await linked();
    if (there) return there;
    const refs = await refsArg(db, userId, input.refs);
    const parent = parentId ? await readTask(db, userId, parentId) : null;
    if (parent && FINISHED.includes(parent.status)) throw new AgentTaskError('The parent task is finished. Reopen it first, or create this one without parent_id.', 409);
    const [open] = await db.select({ n: sql<number>`count(*)` }).from(t).where(and(eq(t.userId, userId), link ? isNotNull(t.linkKey) : isNull(t.linkKey), inArray(t.status, ['open', 'working', 'blocked'])));
    const most = link ? LINKED_TASKS_MAX : OPEN_TASKS_MAX;
    if (!decision && (open?.n ?? 0) >= most) throw new AgentTaskError(`There are already ${most} unfinished tickets. Finish or cancel some first.`, 409);
    const old = replaces ? await changeableTask(db, userId, replaces) : null;
    const taken = async () => {
      if (!old) return;
      const [later] = await db.select({ id: t.id }).from(t).where(eq(t.replaces, old.id)).limit(1);
      if (later) throw new AgentTaskError(`${old.id} was already replaced by ${later.id}. Read that one, and replace it if it no longer holds. Nothing was changed.`, 409);
    };
    if (old && (!old.saidJson || old.status !== 'done')) throw new AgentTaskError(`${old.id} is not a decision, or a question answered in the user's words, so there is nothing to replace.`, 409);
    await taken();
    await input.admit?.();
    // A part of a task belongs to its project unless told otherwise.
    const folderId = old ? old.folderId : (input.folderId ?? parent?.folderId ?? null);
    const access = await projectAccess(db, userId, folderId);
    if (access?.role === 'view') throw new AgentTaskError(VIEW_ONLY, 403);
    const id = pid('tsk', now);
    const entryId = pid('tse', now);
    const words = claim ? 'Created and claimed.' : 'Created.';
    const status = decision ? 'done' : claim ? 'working' : 'open';
    // Another system needs what the ticket says, not that it was made.
    const event = ticketEvent(db, { id, title, createdAt: now }, { entryId, kind: 'created', text: brief, status, link, ticketKind: kind, said, replaces, ...byline(actor, userId) }, now);
    const write = db.batch([
      db.insert(t).values({
        id,
        userId,
        folderId,
        shared: access?.shares ?? false,
        parentId,
        title,
        brief,
        workspace: workspace ?? parent?.workspace ?? null,
        status,
        forAgent,
        createdBy: actor.name,
        holder: claim ? actor.name : null,
        holderConnectionId: claim && actor.kind === 'agent' ? actor.connectionId : null,
        claimId: claim ? entryId : null,
        leaseUntil: claim ? now + LEASE_MS : null,
        seq: 1,
        lastEntryId: entryId,
        createdAt: now,
        updatedAt: now,
        linkSystem: link?.system ?? null,
        linkKey: link?.key ?? null,
        linkUrl: link?.url ?? null,
        linkConnectionId: link && actor.kind === 'agent' ? actor.connectionId : null,
        kind,
        saidJson: said ? JSON.stringify(said) : null,
        replaces,
      }),
      event.insert,
      logStatement(db, id, { id: entryId, kind: 'created', text: words, refs, facts, request: key, argsHash, ...byline(actor, userId) }, now),
      // The parent may have been deleted since it was read.
      ...(parentId ? [db.update(t).set({ parentId: null }).where(and(eq(t.id, id), notExists(db.select({ id: other.id }).from(other).where(eq(other.id, parentId)))))] : []),
    ]);
    try {
      await write;
    } catch (error) {
      // The same ticket sent twice at once: the other one landed.
      const twin = await linked();
      if (twin) return twin;
      await taken();
      throw error;
    }
    await tell(event, request);
    return answer(id, entryId);
  }, (entry) => answer(entry.taskId, entry.id));
}

const CLAIM_ATTEMPTS = 5;
const FULL = `This task's log is full (${ENTRIES_HARD_MAX} entries). It can only be finished or cancelled: create a new task for what is left.`;

/** Takes a free task. Exactly one of several agents claiming at once gets it. */
export async function claimTask(
  db: Db,
  userId: string,
  actor: Extract<Actor, { kind: 'agent' }>,
  id: string,
  options: { takeOver?: boolean; resume?: boolean; reason?: unknown; workspace?: unknown; claimExpiresAt?: unknown } & Request = {},
  now = Date.now(),
) {
  const reason = text(options.reason, 'reason', 500);
  if (options.takeOver && !reason) throw new AgentTaskError('take_over needs a reason, which the log keeps: say how you know the holder has stopped.');
  const seenLease = options.takeOver ? Date.parse(line(options.claimExpiresAt, 'claim_expires_at', 40)) : null;
  // Which claim it means: without it, the second of two agents told that a holder is dead would evict the first.
  if (Number.isNaN(seenLease)) throw new AgentTaskError('take_over needs claim_expires_at as you last saw it on the task, so it can only end the claim you mean.');
  if (options.takeOver && options.resume) throw new AgentTaskError('Use resume for a claim of your own that you lost, or take_over for another agent’s, not both.');
  const workspace = line(options.workspace, 'workspace', WORKSPACE_MAX) || null;
  const key = requestId(options.id);
  const answer = async (entryId: string) => {
    const [row, unseen] = await Promise.all([readTask(db, userId, id), news(db, userId, id, entryId)]);
    if (row.claimId !== entryId) throw new AgentTaskError(`Your earlier claim on this task has ended${row.holder ? `, and ${row.holder} has it now` : ''}. Read it with get_ticket.`, 409);
    const { log, brief, subtasks, cursor, ...task } = await getTask(db, userId, id, {}, now);
    // resume_work has just told a resuming agent the rest, and its context is what it is short of.
    return { ...task, ...(options.resume ? { ...unseen, read_more: 'get_ticket has the brief and the whole log.' } : { brief, log, subtasks, cursor }), claim_id: entryId };
  };
  return once(db, userId, actor, key, ['claim', actor.name, id, options.takeOver === true, options.resume === true, workspace, reason, seenLease], async (argsHash) => {
    for (let attempt = 1; ; attempt += 1) {
      const before = await changeableTask(db, userId, id);
      if (before.seq >= ENTRIES_HARD_MAX) throw new AgentTaskError(FULL, 409);
      const entryId = pid('tse', now);
      const lapsed = before.claimId ? before.holder : null;
      // An agent whose context was reset has lost its claim id with it. The same name on the same connection may
      // pick its own claim up again; the old id stops working, so if the first session is in fact alive it is told.
      const own = options.resume === true && before.holderConnectionId === actor.connectionId && before.holder?.toLowerCase() === actor.name.toLowerCase();
      if (options.resume && before.claimId && !own) {
        throw new AgentTaskError(`This claim is not yours to resume: ${before.holder ?? 'another agent'} has it${before.holderConnectionId === actor.connectionId ? ', on this same connection. If that was you, use that name as agent' : ''}.`, 409);
      }
      const held = before.claimId ? eq(t.claimId, before.claimId) : isNull(t.claimId);
      const words = own ? 'Resumed its own work after losing its context.' : lapsed ? `Took over from ${lapsed}${reason ? `: ${reason}` : ', whose claim had lapsed.'}` : 'Claimed.';
      const status = own ? before.status : 'working';
      const event = ticketEvent(db, before, { entryId, kind: 'claimed', text: words, status, link: linkOf(before), ticketKind: before.kind, ...byline(actor, userId) }, now);
      const [changed] = await db.batch([
        db
          .update(t)
          .set({
            status,
            ...(before.workspace ? {} : { workspace }),
            holder: actor.name,
            holderConnectionId: actor.connectionId,
            claimId: entryId,
            leaseUntil: now + LEASE_MS,
            seq: sql`${t.seq} + 1`,
            lastEntryId: entryId,
            updatedAt: now,
          })
          .where(
            and(
              eq(t.id, id),
              readable(t, userId),
              inArray(t.status, ['open', 'working', 'blocked']),
              // Only the claim just read, so the log is right about whose it was.
              held,
              own ? undefined : or(isNull(t.claimId), lt(t.leaseUntil, now + 1), seenLease === null ? undefined : eq(t.leaseUntil, seenLease)),
            ),
          )
          .returning({ id: t.id }),
        logStatement(db, id, {
          id: entryId,
          kind: 'claimed',
          text: words,
          refs: [],
          request: key,
          argsHash,
          ...byline(actor, userId),
        }, now),
        event.insert,
      ]);
      if (!changed.length) {
        const row = await readTask(db, userId, id);
        // Let go of, or taken and dropped, between the read and the write: it is still there to be had.
        if (attempt < CLAIM_ATTEMPTS && row.claimId !== before.claimId && claimable(row, now)) continue;
        if (options.takeOver && row.claimId && !FINISHED.includes(row.status)) {
          throw new AgentTaskError(`${row.holder ?? 'Another agent'} has been active on this task, or taken it, since you looked: its claim now runs until ${iso(row.leaseUntil ?? now)}. Nothing was changed. Read the log with get_ticket before you decide again.`, 409);
        }
        if (FINISHED.includes(row.status)) throw new AgentTaskError(`This task is ${row.status}. Reopen it with update_ticket if there is more to do.`, 409);
        throw new AgentTaskError(
          `${row.holder ?? 'Another agent'} has this task until ${row.leaseUntil ? iso(row.leaseUntil) : 'it lets go'}, so leave the work to it. ` +
            'Pick another task, or add a note to this one. ' +
            (row.holderConnectionId === actor.connectionId ? `If ${row.holder ?? 'that'} was you before your context was reset, claim it with that name and resume true. ` : '') +
            'A claim lapses by itself when its holder goes quiet.',
          409,
        );
      }
      await tell(event, options);
      return answer(entryId);
    }
  }, (entry) => answer(entry.id));
}

const ACTIONS: Record<TaskAction, { kind: EntryKind; status?: TaskStatus; needsClaim: boolean; endsClaim: boolean; textRequired: boolean }> = {
  note: { kind: 'note', needsClaim: false, endsClaim: false, textRequired: true },
  progress: { kind: 'progress', status: 'working', needsClaim: true, endsClaim: false, textRequired: true },
  blocked: { kind: 'blocked', status: 'blocked', needsClaim: true, endsClaim: false, textRequired: true },
  handoff: { kind: 'handoff', status: 'open', needsClaim: true, endsClaim: true, textRequired: true },
  done: { kind: 'done', status: 'done', needsClaim: true, endsClaim: true, textRequired: true },
  cancel: { kind: 'cancelled', status: 'cancelled', needsClaim: true, endsClaim: true, textRequired: true },
  reopen: { kind: 'reopened', status: 'open', needsClaim: false, endsClaim: true, textRequired: true },
  answer: { kind: 'answered', status: 'done', needsClaim: false, endsClaim: true, textRequired: true },
};
/** What a parent task's log hears about its parts. */
const TOLD_TO_PARENT: Partial<Record<EntryKind, string>> = {
  done: 'finished',
  answered: 'answered',
  blocked: 'is blocked on',
  handoff: 'handed on',
  cancelled: 'cancelled',
  released: 'released',
};
const PARENT_EXCERPT = 1_000;

export interface TaskUpdate extends FactInput {
  /** With answer: the person's exact words, when the answer is theirs. */
  said?: unknown;
  action: unknown;
  text?: unknown;
  claimId?: unknown;
  /** With release: who the person saw holding it, so nobody else is let go. */
  holder?: unknown;
  forAgent?: unknown;
  refs?: unknown;
  /** The ticket this became in another system, once it has one there. */
  link?: unknown;
}

export async function updateTask(db: Db, userId: string, actor: Actor, id: string, input: TaskUpdate, request: Request = {}, now = Date.now()) {
  const release = actor.kind === 'person' && input.action === 'release';
  const action = TASK_ACTIONS.find((name) => name === input.action);
  if (!action && !release) throw new AgentTaskError(`action must be one of ${TASK_ACTIONS.join(', ')}`);
  const rule = action ? ACTIONS[action] : { kind: 'released' as const, status: 'open' as const, needsClaim: false, endsClaim: true, textRequired: false };
  // What a person types as an answer is their own words.
  const said = await saidArg(db, userId, actor, input.said ?? (action === 'answer' && actor.kind === 'person' ? { words: input.text } : undefined), now);
  if (said && action !== 'answer') throw new AgentTaskError('said goes with action answer, or with a new ticket of kind decision');
  let words = text(input.text, 'text', ENTRY_MAX) || (said?.words ?? '');
  if (!words) {
    // A person's button press says enough; an agent has to leave the next one something to go on.
    if (rule.textRequired && (actor.kind === 'agent' || action === 'note')) {
      throw new AgentTaskError(action === 'handoff' ? 'text is required: what is done, what is left, and anything the next agent would otherwise have to rediscover.' : 'text is required');
    }
    words = release ? 'Released, so another agent can take it.' : 'No message.';
  }
  const forAgent = line(input.forAgent, 'for_agent', AGENT_MAX) || null;
  if (forAgent && action !== 'handoff' && action !== 'reopen') throw new AgentTaskError('for_agent goes with handoff or reopen');
  const claimId = line(input.claimId, 'claim_id', 64) || null;
  const seenHolder = release ? line(input.holder, 'holder', AGENT_MAX) : '';
  const facts = factsArg(input);
  const link = linkArg(input.link);
  // The plan and what no longer holds are the holder's to say: a comment, or a holder that was replaced, must not change them.
  const steers = action === 'note' && actor.kind === 'agent' && Boolean(facts?.next_steps.length || facts?.retire.length);
  const key = requestId(request.id);

  return once(db, userId, actor, key, ['update', actor.name, id, input.action, words, claimId, forAgent, input.refs ?? null, facts, ...(link ? [link] : []), ...(input.said ? [input.said] : [])], async (argsHash) => {
    const refs = await refsArg(db, userId, input.refs);
    const row = await changeableTask(db, userId, id);
    if (action === 'answer' && row.kind !== 'question') throw new AgentTaskError('Only a question takes an answer. Comment on this one with action note.', 409);
    if (action === 'reopen' && row.kind === 'decision') throw new AgentTaskError('A decision is not reopened. When the user decides something else, open a decision that replaces it.', 409);
    if (link && row.linkKey && (row.linkSystem !== link.system || row.linkKey !== link.key)) {
      throw new AgentTaskError(`This task is already linked to ${row.linkSystem} ${row.linkKey}. Nothing was changed.`, 409);
    }
    const refuseTwin = async () => {
      if (!link) return;
      const [twin] = await db.select({ id: t.id }).from(t).where(and(or(eq(t.userId, row.userId), readable(t, userId)), eq(t.linkSystem, link.system), eq(t.linkKey, link.key), ne(t.id, id))).limit(1);
      if (twin) throw new AgentTaskError(`${link.system} ${link.key} is already linked to the task ${twin.id}. Nothing was changed.`, 409);
    };
    await refuseTwin();
    // The system a ticket came from runs it, so its word ends the work here too.
    const runsIt = actor.kind === 'agent' && row.linkConnectionId === actor.connectionId && (action === 'done' || action === 'cancel');
    if (row.seq >= ENTRIES_HARD_MAX && action !== 'done' && action !== 'cancel') throw new AgentTaskError(FULL, 409);
    if (row.seq >= ENTRIES_MAX && actor.kind === 'agent' && (action === 'note' || action === 'progress' || action === 'blocked')) {
      throw new AgentTaskError(`This task's log is full (${ENTRIES_MAX} entries). Finish it or hand it on, and create a new task for the rest.`, 409);
    }
    if (facts && facts.retire.length + facts.decisions.length + facts.constraints.length) {
      const live = new Set(currentFacts(await factRows(db, userId, id)).map((fact) => fact.id));
      const unknown = facts.retire.filter((fact) => !live.has(fact));
      if (unknown.length) throw new AgentTaskError(`Nothing in force on this task has the id ${unknown.join(', ')}. retire takes the ids resume_work and get_ticket show beside decisions and constraints, such as "4.d1".`);
      if (live.size - facts.retire.length + facts.decisions.length + facts.constraints.length > STANDING_MAX) {
        throw new AgentTaskError(`A task keeps up to ${STANDING_MAX} decisions and constraints in force. retire those that no longer matter, or put the detail in a note and link it with refs.`, 409);
      }
    }
    const entryId = pid('tse', now);
    const finished = inArray(t.status, FINISHED);
    const unfinished = inArray(t.status, ['open', 'working', 'blocked']);
    const guards: (SQL | undefined)[] = [
      action === 'note' ? undefined : action === 'reopen' ? finished : unfinished,
      actor.kind === 'agent' && rule.needsClaim && !runsIt
        ? (action === 'done' || action === 'cancel') && !claimId
          // Work nobody holds can be closed by anyone; held work only by its holder.
          ? or(isNull(t.claimId), lt(t.leaseUntil, now + 1))
          : eq(t.claimId, claimId ?? '')
        : undefined,
      steers ? or(isNull(t.claimId), lt(t.leaseUntil, now + 1), eq(t.claimId, claimId ?? '')) : undefined,
      seenHolder ? eq(t.holder, seenHolder) : undefined,
      link ? or(isNull(t.linkKey), and(eq(t.linkSystem, link.system), eq(t.linkKey, link.key))) : undefined,
    ];
    const event = ticketEvent(db, row, { entryId, kind: rule.kind, text: words, status: rule.status ?? row.status, link: link ?? linkOf(row), ticketKind: row.kind, said, ...byline(actor, userId) }, now);
    // Any word from the holder shows it is alive.
    const renews = !rule.endsClaim && claimId !== null;
    const entry = { id: entryId, kind: rule.kind, text: words, refs, facts, request: key, argsHash, ...byline(actor, userId) };
    const change = db
      .update(t)
      .set({
        ...(rule.status ? { status: rule.status } : {}),
        // Asked again, it is no longer settled.
        ...(action === 'answer' ? { saidJson: said ? JSON.stringify(said) : null } : action === 'reopen' ? { saidJson: null } : {}),
        ...(rule.endsClaim ? { holder: null, holderConnectionId: null, claimId: null, leaseUntil: null, forAgent } : {}),
        ...(renews ? { leaseUntil: sql`CASE WHEN ${t.claimId} = ${claimId} THEN ${now + LEASE_MS} ELSE ${t.leaseUntil} END` } : {}),
        seq: sql`${t.seq} + 1`,
        lastEntryId: entryId,
        updatedAt: now,
        ...(link ? { linkSystem: link.system, linkKey: link.key, linkUrl: link.url ?? row.linkUrl } : {}),
        ...(link && !row.linkKey && actor.kind === 'agent' ? { linkConnectionId: actor.connectionId } : {}),
      })
      .where(and(eq(t.id, id), readable(t, userId), ...guards))
      .returning({ id: t.id });
    const log = logStatement(db, id, entry, now);
    const told = row.parentId ? TOLD_TO_PARENT[rule.kind] : undefined;
    // The same link put on two tickets at once: the index lets one through, and the other is told so.
    const orTwin = async (error: unknown): Promise<never> => {
      await refuseTwin();
      throw error;
    };
    let changed: { id: string }[];
    if (row.parentId && told) {
      const parentEntry = pid('tse', now);
      const excerpt = [...words].length > PARENT_EXCERPT ? `${[...words].slice(0, PARENT_EXCERPT).join('')}…` : words;
      [changed] = await db.batch([
        change,
        log,
        event.insert,
        db
          .update(t)
          .set({ seq: sql`${t.seq} + 1`, lastEntryId: parentEntry, updatedAt: now })
          // Only if the change above landed.
          .where(and(eq(t.id, row.parentId), readable(t, userId), lt(t.seq, ENTRIES_HARD_MAX), sql`EXISTS (SELECT 1 FROM agent_task_entries WHERE id = ${entryId})`)),
        logStatement(db, row.parentId, { ...entry, facts: null, id: parentEntry, kind: 'subtask', text: `${actor.name} ${told} "${row.title}" (${row.id}): ${excerpt}`, request: null, argsHash: null }, now),
      ]).catch(orTwin);
    } else {
      [changed] = await db.batch([change, log, event.insert]).catch(orTwin);
    }
    if (!changed.length) await refuse(db, userId, id, action, claimId, seenHolder);
    await tell(event, request);
    return changeAnswer(db, userId, id, entryId, now);
  }, (entry) => changeAnswer(db, userId, id, entry.id, now));
}

/** Removes a task and its log for good. The person's alone to do; its subtasks stay, on their own. */
export async function deleteTask(db: Db, userId: string, id: string): Promise<void> {
  if ((await readTask(db, userId, id)).userId !== userId) throw new AgentTaskError('Only whoever this task belongs to can delete it. You can cancel it instead.', 403);
  await db.batch([
    db.update(t).set({ parentId: null }).where(eq(t.parentId, id)),
    db.delete(e).where(eq(e.taskId, id)),
    db.delete(t).where(and(eq(t.userId, userId), eq(t.id, id))),
  ]);
}

/**
 * What others logged between a writer's last entry and the one it just made. Its next read starts
 * from the cursor it is given here, so anything it was not shown would be missed for good. A writer
 * with no earlier entry gets no cursor: only it knows how far it has read.
 */
async function news(db: Db, userId: string, taskId: string, entryId: string): Promise<{ cursor?: number; news?: TaskEntry[] }> {
  const [own] = await db.select().from(e).where(and(eq(e.id, entryId), eq(e.taskId, taskId))).limit(1);
  if (!own?.connectionId) return {};
  const [last] = await db
    .select({ seq: e.seq })
    .from(e)
    // A subtask's news is on this log under its writer's name, but says nothing about what that writer read here.
    .where(and(eq(e.taskId, taskId), lt(e.seq, own.seq), ne(e.kind, 'subtask'), eq(e.connectionId, own.connectionId), eq(e.agent, own.agent)))
    .orderBy(desc(e.seq))
    .limit(1);
  if (!last) return {};
  if (last.seq === own.seq - 1) return { cursor: own.seq };
  const between = await db.select().from(e).where(and(eq(e.taskId, taskId), gt(e.seq, last.seq), lt(e.seq, own.seq))).orderBy(asc(e.seq)).limit(LIST_MAX);
  const shown = page(between);
  const newest = shown[shown.length - 1].seq;
  return { cursor: newest === own.seq - 1 ? own.seq : newest, news: await shownEntries(db, userId, shown, await factRows(db, userId, taskId)) };
}

/** Short on purpose: the holder already knows the brief and what it has seen of the log. */
async function changeAnswer(db: Db, userId: string, id: string, entryId: string, now: number) {
  const [row, unseen] = await Promise.all([readTask(db, userId, id), news(db, userId, id, entryId)]);
  const [task] = await summaries(db, [row], now);
  const [left] = await db.select({ n: sql<number>`count(*)` }).from(t).where(and(readable(t, userId), eq(t.parentId, id), ne(t.status, 'done'), ne(t.status, 'cancelled')));
  return { ...task, ...unseen, ...(left?.n ? { unfinished_subtasks: left.n } : {}) };
}

async function refuse(db: Db, userId: string, id: string, action: TaskAction | undefined, claimId: string | null, seenHolder: string): Promise<never> {
  const row = await readTask(db, userId, id);
  if (seenHolder && !FINISHED.includes(row.status)) throw new AgentTaskError(row.holder ? `${row.holder} has this task now, not ${seenHolder}. Nothing was changed.` : 'Nobody has this task any more, so there is nothing to free.', 409);
  if (action === 'note') throw new AgentTaskError(`${row.holder ?? 'Another agent'} has this task, so its next_steps and retire are not yours to change. Say it in the text of your note instead.`, 409);
  if (action === 'reopen') throw new AgentTaskError('This task is not finished, so there is nothing to reopen.', 409);
  if (FINISHED.includes(row.status)) throw new AgentTaskError(`This task is already ${row.status}. Read its log with get_ticket before doing more; reopen it if work is left.`, 409);
  if (!claimId && !row.claimId) throw new AgentTaskError('Claim the task first with claim_ticket, then pass the claim_id it gives you. To comment without taking it, use action note.', 409);
  throw new AgentTaskError(
    claimId
      ? `Your claim on this task has ended${row.holder ? `, and ${row.holder} has it now` : ''}. Stop working on it, and read its log with get_ticket.`
      : `${row.holder ?? 'Another agent'} has this task. To tell it something use action note. If you are ${row.holder ?? 'its holder'}, pass your claim_id.`,
    409,
  );
}
