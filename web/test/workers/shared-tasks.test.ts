// Agents working with each other through the MCP server, each on its own
// connection, against a real D1: the whole flow, then what goes wrong in
// practice (claims at the same moment, a holder that dies, lost replies).
// Synthetic users and tokens only.
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import { aboutTopic } from '../../../workers/mcp/src/shared-tasks';
import * as schema from '../../src/db/schema';
import * as mcpRepo from '../../src/db/repo/mcp';
import { claimTask, ENTRIES_HARD_MAX, ENTRIES_MAX, LEASE_MS, OPEN_TASKS_MAX, updateTask, waitForTask } from '../../src/server/agent-tasks';

const testEnv = env as unknown as { DB: D1Database; AUDIO_BUCKET: R2Bucket; TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const db = drizzle(testEnv.DB, { schema });
const USER = 'user_tasks';
const OTHER = 'user_tasks_other';

vi.mock('../../src/server/drops-hub', async (original) => ({ ...(await original<object>()), publishSync: async () => undefined }));

interface Task {
  id: string;
  title: string;
  status: string;
  holder: string | null;
  claimable: boolean;
  claim_expires_at?: string;
  next_steps?: { steps: string[] } | null;
  claim_id?: string;
  cursor: number;
  brief: string;
  changed?: boolean;
  replayed?: boolean;
  earlier_before?: number;
  more_after?: boolean;
  unfinished_subtasks?: number;
  log: { seq: number; kind: string; agent: string; connection?: string; person?: true; text: string; refs?: { id: string; title: string | null; kind: string | null }[] }[];
  subtasks: { id: string; status: string }[];
}

class Client {
  constructor(readonly token: string, readonly name: string) {}
  static async connect(name: string, scopes: ('read' | 'write')[] = ['read', 'write'], userId = USER) {
    const minted = await mcpRepo.mintToken(db, { userId, name, scopes });
    return new Client(minted.rawToken, name);
  }
  async rpc(method: string, params: Record<string, unknown> = {}) {
    const response = await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
      { DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, AI: {}, VECTORIZE: {}, PROCESSING_QUEUE: { send: async () => undefined } } as unknown as Parameters<typeof mcpWorker.fetch>[1],
    );
    return (await response.json<{ result: { tools: { name: string }[]; instructions: string; isError?: boolean; content: { text: string }[] } }>()).result;
  }
  async call<T = Task>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.rpc('tools/call', { name, arguments: name.includes('shared_task') && !/^(list|get)/.test(name) ? { agent: this.name, ...args } : args });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text) as T;
  }
  create = (args: Record<string, unknown> = {}) => this.call('create_shared_task', { title: 'Migrate billing', brief: 'Move invoices to the new table.', ...args });
  claim = (id: string, args: Record<string, unknown> = {}) => this.call('claim_shared_task', { id, ...args });
  update = (id: string, action: string, text: string, args: Record<string, unknown> = {}) => this.call('update_shared_task', { id, action, text, ...args });
  read = (id: string, args: Record<string, unknown> = {}) => this.call('get_shared_task', { id, ...args });
}

const kinds = (task: Task) => task.log.map((entry) => entry.kind);
/** Makes the current claim older, as if its holder had gone quiet. */
const goQuiet = (id: string) => testEnv.DB.prepare('UPDATE agent_tasks SET lease_until = ? WHERE id = ?').bind(Date.now() - 1, id).run();

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

let planner: Client;
let builder: Client;
beforeEach(async () => {
  await testEnv.DB.batch(
    ['agent_task_entries', 'agent_tasks', 'note_requests', 'webhook_outbox', 'captures', 'rate_limits', 'mcp_tokens', 'folders', 'users'].map((table) => testEnv.DB.prepare(`DELETE FROM ${table}`)),
  );
  const now = Date.now();
  await testEnv.DB.batch(
    [USER, OTHER].map((id) =>
      testEnv.DB.prepare(`INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES (?, 'whisper', 'en', 0, ?, ?)`).bind(id, now, now),
    ),
  );
  planner = await Client.connect('Claude Code');
  builder = await Client.connect('Codex');
});

describe('two agents on one piece of work', () => {
  it('delegate, build on a linked note, hand back, review and finish', async () => {
    const note = await planner.call<{ id: string }>('save_note', { title: 'Billing findings', text: 'Invoices are written in two places.' });
    const task = await planner.create({ refs: [note.id], for_agent: 'Codex' });
    expect(task).toMatchObject({ status: 'open', holder: null, claimable: true });
    expect(task.claim_id).toBeUndefined();

    // Codex comes looking, in a session that has seen nothing of the first.
    const found = await builder.call<{ tasks: Task[] }>('list_shared_tasks', { status: 'claimable', for_agent: 'codex' });
    expect(found.tasks.map((t) => t.id)).toEqual([task.id]);
    const mine = await builder.claim(task.id);
    expect(mine).toMatchObject({ status: 'working', holder: 'Codex', claimable: false, brief: 'Move invoices to the new table.' });
    expect(mine.log[0].refs).toEqual([{ id: note.id, title: 'Billing findings', kind: 'note' }]);
    expect((await builder.call<{ text: string }>('get', { id: mine.log[0].refs![0].id })).text).toContain('two places');

    await builder.update(task.id, 'progress', 'Moved the first writer.', { claim_id: mine.claim_id });
    const plan = await builder.call<{ id: string }>('save_note', { title: 'Cutover plan', text: 'Backfill, then switch.' });
    await builder.update(task.id, 'handoff', 'First writer moved. Second is left; mind the retry path.', { claim_id: mine.claim_id, for_agent: 'Claude Code', refs: [plan.id] });

    // The planner, which had been following, sees everything since it last looked and picks it up.
    const news = await planner.read(task.id, { after: task.cursor });
    expect(kinds(news)).toEqual(['claimed', 'progress', 'handoff']);
    expect(news.log[2]).toMatchObject({ agent: 'Codex', connection: 'Codex', refs: [{ id: plan.id, title: 'Cutover plan' }] });
    const back = await planner.claim(task.id);
    const done = await planner.update(task.id, 'done', 'Both writers moved.', { claim_id: back.claim_id });
    expect(done).toMatchObject({ status: 'done', holder: null });

    const history = await builder.read(task.id);
    expect(history.log.map((entry) => [entry.seq, entry.kind, entry.agent])).toEqual([
      [1, 'created', 'Claude Code'], [2, 'claimed', 'Codex'], [3, 'progress', 'Codex'],
      [4, 'handoff', 'Codex'], [5, 'claimed', 'Claude Code'], [6, 'done', 'Claude Code'],
    ]);
    expect((await builder.call<{ tasks: Task[] }>('list_shared_tasks')).tasks).toEqual([]);

    // Not good enough after all.
    await builder.update(task.id, 'reopen', 'Refunds still use the old table.');
    expect(await planner.read(task.id)).toMatchObject({ status: 'open', claimable: true });
  });

  it('split work into parts, and one wait on the parent covers them all', async () => {
    const parent = await planner.create({ claim: true });
    expect(parent.claim_id).toBeTruthy();
    const part = await planner.create({ title: 'Backfill', brief: 'Copy old rows.', parent_id: parent.id });
    const mine = await builder.claim(part.id);

    const waiting = waitForTask(db, USER, parent.id, parent.cursor, 20, { sleep: () => new Promise((resolve) => setTimeout(resolve, 20)) });
    await builder.update(part.id, 'blocked', 'Which currency do old rows use?', { claim_id: mine.claim_id });
    const heard = await waiting;
    expect(heard.changed).toBe(true);
    expect(heard.log[0]).toMatchObject({ kind: 'subtask', agent: 'Codex', text: `Codex is blocked on "Backfill" (${part.id}): Which currency do old rows use?` });

    await planner.update(part.id, 'note', 'All USD.');
    expect((await builder.read(part.id, { after: mine.cursor })).log.at(-1)).toMatchObject({ kind: 'note', text: 'All USD.' });
    // Every change to the parent says how many parts are still open.
    expect(await planner.update(parent.id, 'progress', 'Waiting on the backfill.', { claim_id: parent.claim_id })).toMatchObject({ unfinished_subtasks: 1 });
    await builder.update(part.id, 'done', '4,210 rows copied.', { claim_id: mine.claim_id });
    const after = await planner.read(parent.id);
    expect(after.log.at(-1)?.text).toContain('4,210 rows copied');
    expect(after.subtasks).toMatchObject([{ id: part.id, status: 'done' }]);
  });

  it('run into each other’s open work through agent_context, even on a long question', async () => {
    const task = await planner.create();
    const context = await builder.call<{ shared_tasks?: Task[] }>('agent_context', { query: 'what is left to do on migrating the billing invoices to the new table this week' });
    expect(context.shared_tasks?.map((t) => t.id)).toEqual([task.id]);
    expect(await builder.call('agent_context', { query: 'holiday photos' })).not.toHaveProperty('shared_tasks');
  });
});

describe('claims', () => {
  it('give a task to exactly one of many agents claiming at once', async () => {
    const task = await planner.create();
    const agents = await Promise.all(Array.from({ length: 8 }, (_, i) => Client.connect(`Agent ${i}`)));
    const results = await Promise.allSettled(agents.map((agent) => agent.claim(task.id)));
    const won = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    expect(won).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect(String(result.reason)).toContain(`${won[0].holder} has this task until`);
    const after = await planner.read(task.id);
    expect(after.holder).toBe(won[0].holder);
    // Losing leaves nothing in the history.
    expect(kinds(after)).toEqual(['created', 'claimed']);
  });

  it('tell two sessions on one connection with one name apart', async () => {
    const task = await planner.create();
    await planner.claim(task.id);
    await expect(planner.claim(task.id)).rejects.toThrow('Claude Code has this task until');
    await expect(planner.update(task.id, 'done', 'Done?')).rejects.toThrow('pass your claim_id');
  });

  it('lapse when the holder goes quiet, and the late holder is stopped, not merged', async () => {
    const task = await planner.create();
    const dead = await builder.claim(task.id);
    await builder.update(task.id, 'progress', 'Half way: table A is moved.', { claim_id: dead.claim_id });
    await expect(planner.claim(task.id)).rejects.toThrow('Codex has this task until');

    await goQuiet(task.id);
    const free = await planner.call<{ tasks: Task[] }>('list_shared_tasks', { status: 'claimable' });
    expect(free.tasks).toMatchObject([{ id: task.id, holder: 'Codex', claimable: true }]);
    const rescued = await planner.claim(task.id);
    // What the dead session knew is still there for the next one.
    expect(rescued.log.map((entry) => entry.text)).toContain('Half way: table A is moved.');
    expect(rescued.log.at(-1)?.text).toBe('Took over from Codex, whose claim had lapsed.');

    for (const action of ['progress', 'handoff', 'done', 'cancel']) {
      await expect(builder.update(task.id, action, 'Still here!', { claim_id: dead.claim_id })).rejects.toThrow('Your claim on this task has ended, and Claude Code has it now');
    }
    expect((await planner.read(task.id)).status).toBe('working');
    // It can still say what it knew.
    await builder.update(task.id, 'note', 'I had also moved table B.');
  });

  it('survive a lapse nobody acted on, and are renewed by any word from the holder', async () => {
    const task = await planner.create();
    const mine = await builder.claim(task.id);
    await goQuiet(task.id);
    await builder.update(task.id, 'note', 'Long build, still going.', { claim_id: mine.claim_id });
    await expect(planner.claim(task.id)).rejects.toThrow('Codex has this task until');
    // A note from someone else does not keep a dead holder's claim alive.
    await goQuiet(task.id);
    await planner.update(task.id, 'note', 'Anyone there?', { claim_id: 'tse_not_mine' });
    expect((await planner.claim(task.id)).holder).toBe('Claude Code');
  });

  it('can be taken over early with a reason, by the first of two agents who heard the holder is gone', async () => {
    const task = await planner.create();
    const held = await builder.claim(task.id);
    const seen = { take_over: true, reason: 'The user closed that session.', claim_expires_at: held.claim_expires_at };
    await expect(planner.claim(task.id, { ...seen, reason: undefined })).rejects.toThrow('needs a reason');
    await expect(planner.claim(task.id, { ...seen, claim_expires_at: undefined })).rejects.toThrow('needs claim_expires_at');
    const third = await Client.connect('Cursor');
    const won = await planner.claim(task.id, seen);
    // One after the other: the second is acting on the same old news.
    await expect(third.claim(task.id, seen)).rejects.toThrow('Claude Code has been active on this task, or taken it, since you looked');
    const log = (await planner.read(task.id)).log.filter((entry) => entry.kind === 'claimed');
    expect(log.map((entry) => entry.text)).toEqual(['Claimed.', 'Took over from Codex: The user closed that session.']);
    // At the same moment.
    const results = await Promise.allSettled([builder, third].map((agent) => agent.claim(task.id, { ...seen, claim_expires_at: won.claim_expires_at })));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('are not taken over from a holder that was heard from since', async () => {
    const task = await planner.create();
    const held = await builder.claim(task.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await builder.update(task.id, 'progress', 'Alive.', { claim_id: held.claim_id });
    await expect(planner.claim(task.id, { take_over: true, reason: 'Seems gone.', claim_expires_at: held.claim_expires_at })).rejects.toThrow('since you looked');
  });

  it('keep the plan with the holder: a comment cannot change it, nor can a holder that was replaced', async () => {
    const task = await planner.create();
    const old = await builder.claim(task.id);
    await goQuiet(task.id);
    const mine = await planner.claim(task.id);
    await planner.update(task.id, 'progress', 'Planned.', { claim_id: mine.claim_id, next_steps: ['The plan'], constraints: ['Do not touch production'] });
    for (const change of [{ next_steps: ['Old plan'] }, { retire: ['4.c1'] }]) {
      await expect(builder.update(task.id, 'note', 'Late.', { claim_id: old.claim_id, ...change })).rejects.toThrow('not yours to change');
    }
    // What it knows is still welcome.
    await builder.update(task.id, 'note', 'Late.', { decisions: ['Table B is moved too'] });
    expect(await planner.read(task.id)).toMatchObject({ next_steps: { steps: ['The plan'] }, constraints: [{ id: '4.c1' }], decisions: [{ id: '5.d1', by: 'Codex' }] });
  });
});

describe('news for whoever is writing', () => {
  it('comes with the reply, so that going on from its cursor misses nothing', async () => {
    const task = await planner.create();
    const mine = await builder.claim(task.id);
    await planner.update(task.id, 'note', 'STOP: amounts are in USD.');
    const reply = await builder.update(task.id, 'progress', 'Moved a table.', { claim_id: mine.claim_id });
    expect(reply).toMatchObject({ cursor: 4, news: [{ seq: 3, text: 'STOP: amounts are in USD.' }] });
    const next = await builder.update(task.id, 'progress', 'And another.', { claim_id: mine.claim_id });
    expect(next.cursor).toBe(5);
    expect(next).not.toHaveProperty('news');
  });

  it('stops the cursor where it had to be cut, and gives none to a writer it knows nothing about', async () => {
    const task = await planner.create();
    const mine = await builder.claim(task.id);
    for (let i = 0; i < 5; i++) await planner.update(task.id, 'note', `${i} ${'x'.repeat(7_000)}`);
    const reply = await builder.update(task.id, 'progress', 'Done with that.', { claim_id: mine.claim_id });
    expect(reply.cursor).toBeLessThan(7);
    expect((await builder.read(task.id, { after: reply.cursor })).log[0].seq).toBe(reply.cursor + 1);
    const visitor = await Client.connect('Cursor');
    expect(await visitor.update(task.id, 'note', 'Hello.')).not.toHaveProperty('cursor');
  });

  it('is not thrown off by its own subtasks, which write to the same log', async () => {
    const parent = await planner.create({ claim: true });
    const part = await planner.create({ parent_id: parent.id, claim: true });
    await builder.update(parent.id, 'note', 'Look at this first.');
    await planner.update(part.id, 'done', 'Part done.', { claim_id: part.claim_id });
    const reply = await planner.update(parent.id, 'progress', 'Going on.', { claim_id: parent.claim_id }) as Task & { news: { text: string }[] };
    expect(reply.news.map((entry) => entry.text)).toEqual(['Look at this first.', expect.stringContaining('Part done.')]);
  });
});

describe('lost replies', () => {
  it('can be asked for again at the hourly limit, which refused calls do not use up', async () => {
    const limit = () => testEnv.DB.prepare("SELECT count FROM rate_limits WHERE key LIKE '%mcp-task:%'").first<{ count: number }>();
    await expect(planner.create({ title: '' })).rejects.toThrow('title is required');
    expect(await limit()).toBeNull();
    const first = await planner.create({ request_id: 'last-one-allowed' });
    await testEnv.DB.prepare("UPDATE rate_limits SET count = 60 WHERE key LIKE '%mcp-task:%'").run();
    await expect(planner.create()).rejects.toThrow('too many shared tasks');
    expect(await planner.create({ request_id: 'last-one-allowed' })).toMatchObject({ id: first.id, replayed: true });
  });

  it('are answered again instead of repeating the change', async () => {
    const id = crypto.randomUUID();
    const first = await planner.create({ request_id: `create-${id}`, claim: true });
    const again = await planner.create({ request_id: `create-${id}`, claim: true });
    expect(again).toMatchObject({ id: first.id, claim_id: first.claim_id, replayed: true });
    await planner.update(first.id, 'handoff', 'Over to you.', { claim_id: first.claim_id, request_id: `hand-${id}` });
    await planner.update(first.id, 'handoff', 'Over to you.', { claim_id: first.claim_id, request_id: `hand-${id}` });

    const claimed = await builder.claim(first.id, { request_id: `claim-${id}` });
    // Without this the winner would be locked out of its own task by the lost reply.
    expect(await builder.claim(first.id, { request_id: `claim-${id}` })).toMatchObject({ claim_id: claimed.claim_id, replayed: true });
    const log = (await planner.read(first.id)).log;
    expect(log.map((entry) => entry.kind)).toEqual(['created', 'handoff', 'claimed']);
  });

  it('are safe when the retry races the first call', async () => {
    const task = await planner.create();
    const mine = await builder.claim(task.id);
    const send = () => builder.update(task.id, 'done', 'Shipped.', { claim_id: mine.claim_id, request_id: 'race-request-1' });
    const results = await Promise.all([send(), send(), send()]);
    expect(results.every((result) => result.status === 'done')).toBe(true);
    expect(kinds(await planner.read(task.id))).toEqual(['created', 'claimed', 'done']);
    const created = await Promise.all([1, 2, 3].map(() => planner.create({ title: 'Only once', request_id: 'race-request-2' })));
    expect(new Set(created.map((result) => result.id)).size).toBe(1);
  });

  it('refuse an id reused for something else, and a claim replayed after it ended', async () => {
    const task = await planner.create({ request_id: 'same-request-id' });
    await expect(planner.create({ title: 'Another', request_id: 'same-request-id' })).rejects.toThrow('already used for a different call');
    await builder.claim(task.id, { request_id: 'claim-request-id' });
    await goQuiet(task.id);
    await planner.claim(task.id);
    await expect(builder.claim(task.id, { request_id: 'claim-request-id' })).rejects.toThrow('Your earlier claim on this task has ended, and Claude Code has it now');
  });
});

describe('the log', () => {
  /** As if the task had this many entries. */
  const fill = (id: string, seq: number) => testEnv.DB.prepare('UPDATE agent_tasks SET seq = ? WHERE id = ?').bind(seq, id).run();

  it('stops a looping agent, never the end of the work', async () => {
    const task = await planner.create();
    const mine = await builder.claim(task.id);
    await fill(task.id, ENTRIES_MAX);
    for (const action of ['note', 'progress', 'blocked']) await expect(builder.update(task.id, action, 'More.', { claim_id: mine.claim_id })).rejects.toThrow('log is full');
    await updateTask(db, USER, { kind: 'person', name: 'Will' }, task.id, { action: 'note', text: 'Please finish.' });
    await fill(task.id, ENTRIES_HARD_MAX);
    await expect(builder.update(task.id, 'handoff', 'You.', { claim_id: mine.claim_id })).rejects.toThrow('only be finished or cancelled');
    await expect(planner.claim(task.id)).rejects.toThrow('only be finished or cancelled');
    expect((await builder.update(task.id, 'done', 'Finished.', { claim_id: mine.claim_id })).status).toBe('done');
  });

  it('stays readable however much is recorded', async () => {
    const task = await planner.create({ claim: true });
    const lots = (n: string) => Array.from({ length: 10 }, (_, i) => `${n}${i} ${'y'.repeat(390)}`);
    for (const n of ['a', 'b']) await planner.update(task.id, 'progress', 'Noted.', { claim_id: task.claim_id, decisions: lots(n), constraints: lots(`${n}c`) });
    await expect(planner.update(task.id, 'progress', 'One more.', { claim_id: task.claim_id, decisions: ['z'] })).rejects.toThrow('retire those');
    await planner.update(task.id, 'progress', 'Swapped.', { claim_id: task.claim_id, decisions: ['z'], retire: ['2.d1'] });
    for (let i = 0; i < 8; i++) await planner.update(task.id, 'progress', 'Plan.', { claim_id: task.claim_id, next_steps: lots(`p${i}`) });
    expect(JSON.stringify(await planner.read(task.id)).length).toBeLessThan(70_000);
  });

  it('keeps every entry, numbered without gaps, when many agents write at once', async () => {
    const task = await planner.create();
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? planner : builder).update(task.id, 'note', `Note ${i}`)));
    const log = (await planner.read(task.id)).log;
    expect(log.map((entry) => entry.seq)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
    expect(new Set(log.map((entry) => entry.text)).size).toBe(21);
  });

  it('pages long histories both ways', async () => {
    const task = await planner.create();
    for (let i = 0; i < 6; i++) await planner.update(task.id, 'note', `${i} ${'x'.repeat(7_000)}`);
    const newest = await planner.read(task.id);
    expect(newest.log.map((entry) => entry.seq)).toEqual([5, 6, 7]);
    const older = await planner.read(task.id, { before: newest.earlier_before });
    expect(older.log.at(-1)?.seq).toBe(4);
    const forward = await planner.read(task.id, { after: 0 });
    expect(forward).toMatchObject({ more_after: true });
    expect((await planner.read(task.id, { after: forward.cursor })).log[0].seq).toBe(forward.cursor + 1);
  });

  it('waits only as long as asked, and says when nothing happened', async () => {
    const task = await planner.create();
    const clock = { ms: Date.now() };
    const result = await waitForTask(db, USER, task.id, task.cursor, 5, { now: () => clock.ms, sleep: async (ms) => { clock.ms += ms; } });
    expect(result).toMatchObject({ changed: false, log: [], cursor: task.cursor });
    await expect(planner.read(task.id, { wait_sec: 5 })).rejects.toThrow('wait_sec needs after');
  });

  it('says when a linked note was deleted', async () => {
    const note = await planner.call<{ id: string }>('save_note', { text: 'Gone soon' });
    const task = await planner.create({ refs: [note.id] });
    await testEnv.DB.prepare('UPDATE captures SET deleted_at = 1 WHERE id = ?').bind(note.id).run();
    expect((await builder.read(task.id)).log[0].refs).toEqual([{ id: note.id, title: null, kind: null }]);
    await expect(planner.create({ refs: [note.id] })).rejects.toThrow('No library item has the id');
  });
});

describe('limits on what a connection can do', () => {
  // Claude Code cuts a server's instructions and each tool's description there, without a word.
  it('are explained within the 2 KB a client keeps', async () => {
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    for (const mode of ['manual', 'recall', 'remember']) {
      await testEnv.DB.prepare('UPDATE mcp_tokens SET agent_mode = ?').bind(mode).run();
      expect(bytes((await planner.rpc('initialize')).instructions), mode).toBeLessThanOrEqual(2048);
    }
    const tools = (await planner.rpc('tools/list')).tools as { name: string; description: string }[];
    for (const tool of tools.filter(({ name }) => ['resume_work', 'check_in', 'message_agents'].includes(name) || name.includes('shared_task'))) expect(bytes(tool.description), tool.name).toBeLessThanOrEqual(2048);
  });

  it('show a read-only connection the work but never let it change any', async () => {
    const reader = await Client.connect('Viewer', ['read']);
    const names = (await reader.rpc('tools/list')).tools.map((tool) => tool.name).filter((name) => name.includes('shared_task'));
    expect(names).toEqual(['list_shared_tasks', 'get_shared_task']);
    const task = await planner.create();
    const mine = await builder.claim(task.id);
    // The claim id is the holder's alone.
    expect(JSON.stringify([await reader.read(task.id), await reader.call('list_shared_tasks')])).not.toContain(mine.claim_id);
    await expect(reader.claim(task.id)).rejects.toThrow('needs write access');
  });

  it('keep accounts apart', async () => {
    const stranger = await Client.connect('Claude Code', ['read', 'write'], OTHER);
    const task = await planner.create();
    expect((await stranger.call<{ tasks: Task[] }>('list_shared_tasks', { status: 'all' })).tasks).toEqual([]);
    await expect(stranger.read(task.id)).rejects.toThrow('No shared task has the id');
    await expect(stranger.claim(task.id)).rejects.toThrow('No shared task has the id');
    await expect(stranger.update(task.id, 'note', 'Hello')).rejects.toThrow('No shared task has the id');
    await expect(stranger.create({ parent_id: task.id })).rejects.toThrow('No shared task has the id');
  });

  it('refuse secrets, empty handoffs, unknown projects and endless tasks', async () => {
    await expect(planner.create({ brief: 'Use api_key: sk-123456' })).rejects.toThrow('looks like it contains a password');
    await expect(planner.create({ project: 'Nope' })).rejects.toThrow('No project is named "Nope"');
    const task = await planner.create({ claim: true });
    await expect(planner.update(task.id, 'handoff', ' ', { claim_id: task.claim_id })).rejects.toThrow('what is done, what is left');
    const row = `INSERT INTO agent_tasks (id, user_id, title, brief, status, created_by, seq, last_entry_id, created_at, updated_at) VALUES (?, ?, 't', 'b', 'open', 'x', 1, 'x', 0, 0)`;
    await testEnv.DB.batch(Array.from({ length: OPEN_TASKS_MAX }, (_, i) => testEnv.DB.prepare(row).bind(`tsk_${i}`, USER)));
    await expect(planner.create()).rejects.toThrow('unfinished shared tasks');
  });
});

describe('the person', () => {
  it('frees a task only from the agent they saw on it', async () => {
    const task = await planner.create();
    await builder.claim(task.id);
    await goQuiet(task.id);
    await planner.claim(task.id);
    const person = { kind: 'person' as const, name: 'Will' };
    await expect(updateTask(db, USER, person, task.id, { action: 'release', holder: 'Codex' })).rejects.toThrow('Claude Code has this task now, not Codex');
    expect((await updateTask(db, USER, person, task.id, { action: 'release', holder: 'Claude Code' })).status).toBe('open');
  });

  it('finds a task by a name or word that is not plain ASCII', async () => {
    const task = await planner.create({ title: 'Über Änderung', for_agent: 'Élan' });
    for (const filter of [{ for_agent: 'Élan' }, { query: 'Über' }]) expect((await planner.call<{ tasks: Task[] }>('list_shared_tasks', filter)).tasks.map((found) => found.id)).toEqual([task.id]);
  });

  it('can release, cancel and reopen without a claim, and the agent finds out', async () => {
    const person = { kind: 'person' as const, name: 'Will' };
    const task = await planner.create();
    const mine = await builder.claim(task.id);
    await updateTask(db, USER, person, task.id, { action: 'release' });
    await expect(builder.update(task.id, 'progress', 'More', { claim_id: mine.claim_id })).rejects.toThrow('Your claim on this task has ended.');
    expect((await planner.read(task.id)).log.at(-1)).toMatchObject({ kind: 'released', agent: 'Will', person: true });
    await updateTask(db, USER, person, task.id, { action: 'cancel' });
    await expect(builder.claim(task.id)).rejects.toThrow('This task is cancelled');
    await updateTask(db, USER, person, task.id, { action: 'reopen', text: 'Changed my mind.' });
    expect((await builder.claim(task.id)).status).toBe('working');
  });

  it('is the only one who can release: an agent cannot act as one', async () => {
    const task = await planner.create();
    await builder.claim(task.id);
    await expect(planner.update(task.id, 'release', 'Mine now')).rejects.toThrow('action must be one of');
  });
});

it('a claim lapses at the lease time, not before', async () => {
  const task = await planner.create();
  const actor = (name: string) => ({ kind: 'agent' as const, name, connection: name, connectionId: name });
  const start = Date.now();
  await claimTask(db, USER, actor('A'), task.id, {}, start);
  await expect(claimTask(db, USER, actor('B'), task.id, {}, start + LEASE_MS - 1)).rejects.toThrow('A has this task');
  expect((await claimTask(db, USER, actor('B'), task.id, {}, start + LEASE_MS)).holder).toBe('B');
});

interface Fact {
  id: string;
  text: string;
  by: string;
  connection?: string;
  person?: true;
  at: string;
}
interface Card extends Omit<Task, 'log'> {
  workspace: string | null;
  updated_at: string;
  decisions: Fact[];
  constraints: Fact[];
  next_steps: { steps: string[]; by: string; at: string; seq: number; entries_since: number } | null;
  recent: { seq: number; kind: string; by: string; text: string; at: string }[];
  refs: { id: string; title: string | null; linked_by: string; linked_at: string; changed_at?: string }[];
  how_to_continue: string;
}
interface Resumed {
  as_of: string;
  match: 'one' | 'several' | 'none';
  why?: string;
  task: Card;
  choices?: { id: string; why: string }[];
  also_possible?: { id: string }[];
  background?: unknown;
  next?: string;
}

describe('an agent whose context was reset', () => {
  const resume = (client: Client, args: Record<string, unknown> = {}) => client.call<Resumed>('resume_work', args);
  /** A new session on the same connection: it has the token and nothing else. */
  const reset = (client: Client) => new Client(client.token, client.name);

  /** Work left half done, among other work that has nothing to do with it. */
  async function halfDone() {
    await builder.create({ title: 'Redraw the app icon', brief: 'Rounder corners.', workspace: 'acme/design', claim: true, decisions: ['Use the teal palette'] });
    const note = await planner.call<{ id: string }>('save_note', { title: 'Invoice findings', text: 'Written in two places.' });
    const task = await planner.create({
      workspace: 'github.com/acme/billing.git',
      claim: true,
      refs: [note.id],
      constraints: ['Do not touch the live invoices table; Will has to approve that'],
      decisions: ['Backfill in one batch'],
      next_steps: ['Find every writer'],
    });
    await planner.update(task.id, 'progress', 'Found both writers and moved the first.', {
      claim_id: task.claim_id,
      retire: ['1.d1'],
      decisions: ['Backfill in batches of 500, because one batch timed out'],
      next_steps: ['Move the writer in refunds.ts', 'Run the billing tests'],
    });
    return { note, task };
  }

  it('finds the work with nothing to go on, and gets all it needs to carry on and nothing else', async () => {
    const { note, task } = await halfDone();
    const found = await resume(reset(planner));
    expect(found.match).toBe('one');
    const card = found.task;
    expect(card).toMatchObject({ id: task.id, status: 'working', holder: 'Claude Code', workspace: 'github.com/acme/billing.git', brief: 'Move invoices to the new table.' });
    // Only what still holds, each with who said it and when.
    expect(card.decisions).toEqual([{ id: '2.d1', text: 'Backfill in batches of 500, because one batch timed out', by: 'Claude Code', connection: 'Claude Code', at: expect.any(String) }]);
    expect(card.constraints).toMatchObject([{ id: '1.c1', text: expect.stringContaining('Will has to approve'), by: 'Claude Code' }]);
    expect(card.next_steps).toMatchObject({ steps: ['Move the writer in refunds.ts', 'Run the billing tests'], by: 'Claude Code', seq: 2, entries_since: 0 });
    expect(card.recent.map((entry) => entry.text)).toEqual(['Found both writers and moved the first.']);
    expect(card.refs).toMatchObject([{ id: note.id, title: 'Invoice findings', linked_by: 'Claude Code' }]);
    expect(card.refs[0].changed_at).toBeUndefined();
    expect(JSON.stringify(found)).not.toMatch(/icon|teal/i);
    // The claim's secret is not something a reader gets.
    expect(JSON.stringify(found)).not.toContain(task.claim_id);
  });

  it('gets its own claim back, and whatever still holds the old one is stopped', async () => {
    const { task } = await halfDone();
    const fresh = reset(planner);
    expect((await resume(fresh)).task.how_to_continue).toMatch(/resume true/);
    // Without saying so it is an ordinary claim on held work.
    await expect(fresh.claim(task.id)).rejects.toThrow();
    await builder.update(task.id, 'note', 'Logged between looking and claiming.');
    const back = await fresh.claim(task.id, { resume: true });
    expect(back).toMatchObject({ news: [{ text: 'Logged between looking and claiming.' }] });
    expect(back.claim_id).toBeTruthy();
    // It was just told the rest by resume_work.
    expect(back.log).toBeUndefined();
    expect(back.brief).toBeUndefined();
    expect(back.claim_id).not.toBe(task.claim_id);
    await expect(planner.update(task.id, 'progress', 'Still me?', { claim_id: task.claim_id })).rejects.toThrow();
    expect((await fresh.update(task.id, 'done', 'Refund writer moved; tests pass.', { claim_id: back.claim_id })).status).toBe('done');
  });

  it('is not led by history: what later entries put aside is marked where it stands', async () => {
    const { task } = await halfDone();
    const [created, progress] = (await reset(planner).read(task.id)).log as unknown as Record<string, unknown>[];
    expect(created).toMatchObject({ constraints: [expect.stringContaining('live invoices')], superseded: ['Backfill in one batch'], past_next_steps: ['Find every writer'] });
    expect(created).not.toHaveProperty('decisions');
    expect(created).not.toHaveProperty('next_steps');
    expect(progress).toMatchObject({ next_steps: ['Move the writer in refunds.ts', 'Run the billing tests'] });
    expect(progress).not.toHaveProperty('superseded');
  });

  it('cannot use that to take another agent’s claim', async () => {
    const { task } = await halfDone();
    await expect(builder.claim(task.id, { resume: true })).rejects.toThrow();
    await expect(builder.claim(task.id, { resume: true, agent: 'Claude Code' })).rejects.toThrow();
    await expect(reset(planner).claim(task.id, { resume: true, agent: 'Reviewer' })).rejects.toThrow();
    expect((await planner.update(task.id, 'progress', 'Undisturbed.', { claim_id: task.claim_id })).holder).toBe('Claude Code');
  });

  it('finds the work by topic or by where it is running, from another connection too', async () => {
    const { task } = await halfDone();
    const elsewhere = await Client.connect('Cursor');
    for (const args of [{ topic: 'moving the invoices' }, { topic: 'refunds.ts writer' }, { workspace: '/home/will/code/billing/' }, { agent: 'claude code' }]) {
      expect(await resume(elsewhere, args), JSON.stringify(args)).toMatchObject({ match: 'one', task: { id: task.id } });
    }
    // It is told that someone is on it, not to start alongside.
    expect((await resume(elsewhere, { topic: 'invoices' })).task.how_to_continue).toMatch(/Do not do the same work/);
    await goQuiet(task.id);
    expect((await resume(elsewhere, { topic: 'invoices' })).task.how_to_continue).toMatch(/lapsed/);
  });

  it('is given a choice between equals, never a guess', async () => {
    const first = await planner.create({ title: 'Fix the login page', claim: true });
    const second = await planner.create({ title: 'Speed up search', claim: true });
    const found = await resume(reset(planner));
    expect(found).toMatchObject({ match: 'several', next: expect.stringContaining('ask the user') });
    expect(found.task).toBeUndefined();
    expect(found.choices?.map((choice) => choice.id).sort()).toEqual([first.id, second.id].sort());
    expect(await resume(reset(planner), { topic: 'login page' })).toMatchObject({ match: 'one', task: { id: first.id } });
    expect(await resume(reset(planner), { id: second.id })).toMatchObject({ match: 'one', task: { id: second.id } });
  });

  it('is told when no task fits, with what the library knows instead of a near miss', async () => {
    await halfDone();
    await planner.call('save_note', { title: 'Payroll export', text: 'The payroll export runs on Fridays.' });
    const none = await resume(reset(planner), { topic: 'payroll export' });
    expect(none.match).toBe('none');
    expect(none.task).toBeUndefined();
    expect(JSON.stringify(none.background)).toContain('Payroll export');
    expect(await resume(reset(planner), { workspace: 'acme/website' })).toMatchObject({ match: 'none' });
    expect(await resume(await Client.connect('Cursor'))).toMatchObject({ match: 'none' });
  });

  it('is not handed recordings that do not name the topic', () => {
    const talk = (id: string, title: string, excerpt: string) => ({ id, kind: 'meeting', title, excerpt });
    const found = {
      items: [talk('a', 'Dinner with family', 'We talked about the weekend.'), talk('b', 'Planning', 'The Mac app needs a release.'), { id: 'c', kind: 'note', title: 'Shipping', excerpt: '' }],
      actions: [{ meeting_id: 'a', text: 'Call home' }, { meeting_id: 'b', text: 'Ship it' }],
      note: 'Kept.',
    };
    expect(aboutTopic('Mac app release', found)).toEqual({ items: found.items.slice(1), actions: [found.actions[1]], note: 'Kept.' });
    expect(aboutTopic('payroll', found)).toMatchObject({ items: [{ id: 'c' }], actions: [] });
    // Half of the words will do, one of four will not, and a dictation is held to the same.
    const kept = (topic: string, excerpt: string, kind = 'meeting') => (aboutTopic(topic, { items: [{ ...talk('x', '', excerpt), kind }] }) as { items: unknown[] }).items.length === 1;
    expect(kept('signing Mac app builds', 'The app is for Mac.')).toBe(true);
    expect(kept('signing Mac app builds', 'He bought a Mac.')).toBe(false);
    expect(kept('signing Mac app builds', 'He bought a Mac.', 'dictation')).toBe(false);
    // A short topic, one in a script without spaces, and another form of the word.
    expect(kept('AI', 'We compared AI models.')).toBe(true);
    expect(kept('AI', 'They said we aim for the airport.')).toBe(false);
    expect(kept('car', 'We take care.')).toBe(false);
    // Of a shape it does not know, nothing goes through.
    expect(aboutTopic('AI', { results: found.items })).toEqual({});
    expect(kept('発売', '来週に発売します')).toBe(true);
    expect(kept('release', 'It was released on Friday.')).toBe(true);
  });

  it('can see how stale things are: a log that moved past the plan, a note edited since', async () => {
    const { note, task } = await halfDone();
    await builder.update(task.id, 'note', 'refunds.ts was deleted this morning.');
    await testEnv.DB.prepare('UPDATE captures SET updated_at = ? WHERE id = ?').bind(Date.now() + 60_000, note.id).run();
    const { task: card, as_of } = await resume(reset(planner));
    expect(card.next_steps?.entries_since).toBe(1);
    expect(card.recent.at(-1)).toMatchObject({ kind: 'note', by: 'Codex', text: 'refunds.ts was deleted this morning.' });
    expect(card.refs[0]).toMatchObject({ changed_at: expect.any(String), latest: 'Written in two places.' });
    expect(Date.parse(as_of)).toBeGreaterThanOrEqual(Date.parse(card.updated_at));
  });

  it('learns that its work was finished meanwhile, and does not redo it', async () => {
    const { task } = await halfDone();
    await planner.update(task.id, 'done', 'All moved.', { claim_id: task.claim_id });
    const found = await resume(reset(planner));
    expect(found).toMatchObject({ match: 'one', task: { id: task.id, status: 'done' } });
    // Its plan is over. Steps left for later when it was finished are not.
    expect(found.task.next_steps).toBeNull();
    const read = await planner.read(task.id);
    expect(read.next_steps).toBeNull();
    expect(read.log.some((entry) => 'next_steps' in entry)).toBe(false);
    expect(read.log.some((entry) => 'past_next_steps' in entry)).toBe(true);
    const other = await planner.create({ claim: true, next_steps: ['Move it'] });
    await planner.update(other.id, 'done', 'Moved.', { claim_id: other.claim_id, next_steps: ['Drop the old table in a week'] });
    expect((await planner.read(other.id)).next_steps).toMatchObject({ steps: ['Drop the old table in a week'] });
    expect(found.task.how_to_continue).toMatch(/nothing to carry on/i);
  });

  it('sees only its own account, and nothing it was not allowed to look up by itself', async () => {
    const { task } = await halfDone();
    const stranger = await Client.connect('Claude Code', ['read', 'write'], OTHER);
    expect(await resume(stranger, { topic: 'invoices', workspace: 'acme/billing' })).toMatchObject({ match: 'none' });
    await expect(resume(stranger, { id: task.id })).rejects.toThrow();
    const reader = await Client.connect('Reader', ['read']);
    expect(await resume(reader, { topic: 'invoices' })).toMatchObject({ match: 'one', task: { id: task.id } });

    const named = async (client: Client) => (await client.rpc('tools/list')).tools.map((tool) => tool.name);
    expect(await named(planner)).toContain('resume_work');
    expect((await planner.rpc('initialize')).instructions).toContain('resume_work');
    await testEnv.DB.prepare("UPDATE mcp_tokens SET agent_mode = 'manual' WHERE name = 'Claude Code' AND user_id = ?").bind(USER).run();
    expect(await named(planner)).not.toContain('resume_work');
    await expect(planner.call('resume_work', {})).rejects.toThrow('off for this connection');
    expect((await planner.rpc('initialize')).instructions).not.toContain('call resume_work first');
  });
});
