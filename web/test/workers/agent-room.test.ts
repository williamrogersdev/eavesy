// Agents on different computers finding and writing to each other through the MCP server, against a real D1.
// Synthetic users and tokens only.
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import * as mcpRepo from '../../src/db/repo/mcp';
import * as schema from '../../src/db/schema';
import { ACTIVE_MS, checkIn, deleteMessage, room, sendMessage } from '../../src/server/agent-room';

const testEnv = env as unknown as { DB: D1Database; AUDIO_BUCKET: R2Bucket; TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const db = drizzle(testEnv.DB, { schema });
const USER = 'user_room';
const OTHER = 'user_room_other';

vi.mock('../../src/server/drops-hub', async (original) => ({ ...(await original<object>()), publishSync: async () => undefined }));

interface CheckedIn {
  you: string;
  project: string | null;
  changed?: boolean;
  messages: { id: number; from: string; from_user?: true; text: string; read_by: string[]; task?: { title: string }; refs?: { title: string }[] }[];
  earlier_messages?: { text: string }[];
  agents: { agent: string; computer: string | null; doing: string | null; active: boolean; tasks?: { title: string }[] }[];
  tasks: { title: string }[];
  notes: { title: string }[];
  connected_not_checked_in?: { connection: string }[];
  sent?: { read_by: string[] }[];
}
interface Sent {
  id: number;
  reaches: { agent: string }[];
  note: string;
  replayed?: boolean;
}

class Client {
  constructor(readonly token: string) {}
  static async connect(name: string, scopes: ('read' | 'write')[] = ['read', 'write'], userId = USER) {
    return new Client((await mcpRepo.mintToken(db, { userId, name, scopes })).rawToken);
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
  async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.rpc('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text) as T;
  }
  checkIn = (agent: string, args: Record<string, unknown> = {}) => this.call<CheckedIn>('check_in', { agent, ...args });
  send = (agent: string, text: string, args: Record<string, unknown> = {}) => this.call<Sent>('message_agents', { agent, text, ...args });
  /** What a tool's answer adds about waiting messages. */
  told = async (name: string, args: Record<string, unknown> = {}) => (await this.rpc('tools/call', { name, arguments: args })).content[1]?.text;
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

let claude: Client;
let codex: Client;
beforeEach(async () => {
  await testEnv.DB.batch(
    ['agent_mail', 'agent_presence', 'agent_task_entries', 'agent_tasks', 'webhook_outbox', 'captures', 'rate_limits', 'mcp_tokens', 'folders', 'users'].map((table) => testEnv.DB.prepare(`DELETE FROM ${table}`)),
  );
  const now = Date.now();
  await testEnv.DB.batch(
    [USER, OTHER].map((id) =>
      testEnv.DB.prepare(`INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES (?, 'whisper', 'en', 0, ?, ?)`).bind(id, now, now),
    ),
  );
  claude = await Client.connect('Claude');
  codex = await Client.connect('Codex');
});

describe('agents on two computers', () => {
  it('see each other, and one guides the other without the user carrying a note', async () => {
    const mini = await claude.checkIn('Claude Code', { computer: 'Mac mini', doing: 'Fixing sync', workspace: 'acme/api' });
    expect(mini).toMatchObject({ you: 'Claude Code · Mac mini', messages: [], agents: [] });
    const laptop = await codex.checkIn('Codex', { computer: 'Linux laptop', doing: 'Tests for sync', workspace: '~/code/api' });
    expect(laptop.agents).toMatchObject([{ agent: 'Claude Code · Mac mini', computer: 'Mac mini', doing: 'Fixing sync', active: true }]);

    const sent = await claude.send(mini.you, 'The lock is the cause. Can you test two writers?', { to: 'the Linux laptop' });
    expect(sent.reaches.map((one) => one.agent)).toEqual([laptop.you]);

    // Told in the middle of other work, and still unread until it checks in.
    expect(await codex.told('list_shared_tasks')).toContain(`1 unread message for "${laptop.you}" from "${mini.you}"`);
    const got = await codex.checkIn(laptop.you);
    expect(got.messages).toMatchObject([{ id: sent.id, from: mini.you, text: 'The lock is the cause. Can you test two writers?' }]);
    expect((await codex.checkIn(laptop.you)).messages).toEqual([]);
    expect(await codex.told('list_shared_tasks')).toBeUndefined();
    expect((await codex.checkIn(laptop.you, { include_read: true })).earlier_messages).toHaveLength(1);

    await codex.send(laptop.you, 'Two writers fail as you said.', { reply_to: sent.id });
    const back = await claude.checkIn(mini.you);
    expect(back.messages).toMatchObject([{ from: laptop.you }]);
    expect(back.sent).toMatchObject([{ read_by: [laptop.you] }]);
  });

  it('keep apart on the one connection a hosted assistant has', async () => {
    await claude.checkIn('Claude', { computer: 'Mac mini' });
    await claude.checkIn('Claude', { computer: 'MacBook Pro' });
    const sent = await claude.send('Claude · Mac mini', 'Yours to merge.', { to: 'macbook' });
    expect(sent.reaches.map((one) => one.agent)).toEqual(['Claude · MacBook Pro']);
    expect((await claude.checkIn('Claude · Mac mini')).messages).toEqual([]);
    expect((await claude.checkIn('Claude · MacBook Pro')).messages).toHaveLength(1);
  });

  it('get in one call the project’s tasks and notes, and who holds what', async () => {
    const now = Date.now();
    await testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('f1', ?, 'Billing', ?, ?), ('f2', ?, 'Garden', ?, ?)`).bind(USER, now, now, USER, now, now).run();
    const note = await claude.call<{ id: string }>('save_note', { title: 'Invoice rules', text: 'Net 30.', project: 'Billing' });
    await claude.call('create_shared_task', { agent: 'Claude Code', title: 'Move invoices', brief: 'All of them.', project: 'Billing', claim: true });
    await claude.call('create_shared_task', { agent: 'Claude Code', title: 'Plant beans', brief: 'Two rows.', project: 'Garden' });
    await claude.checkIn('Claude Code', { workspace: 'acme/billing' });
    await claude.send('Claude Code', 'Read this first.', { refs: [note.id] });

    const seen = await codex.checkIn('Codex', { workspace: 'acme/billing' });
    expect(seen.project).toBe('Billing');
    expect(seen.tasks.map((task) => task.title)).toEqual(['Move invoices']);
    expect(seen.notes.map((one) => one.title)).toEqual(['Invoice rules']);
    expect(seen.agents[0].tasks?.map((task) => task.title)).toEqual(['Move invoices']);
    expect(seen.messages[0].refs).toMatchObject([{ title: 'Invoice rules' }]);
    // Sent to its own project, so not to an agent in another. "everyone" is.
    expect((await codex.checkIn('Gardener', { project: 'Garden' })).messages).toEqual([]);
    await claude.send('Claude Code', 'Deploys are frozen.', { to: 'everyone' });
    expect((await codex.checkIn('Gardener')).messages.map((one) => one.text)).toEqual(['Deploys are frozen.']);
  });

  it('are told when a session starts that others are at work', async () => {
    await claude.checkIn('Claude Code', { computer: 'Mac mini', doing: 'Fixing sync' });
    expect(await codex.told('resume_work')).toContain('"Claude Code · Mac mini"');
    expect(await codex.told('list_projects')).toBeUndefined();
  });
});

describe('two computers on one connection, as claude.ai gives them', () => {
  it('do not have the sender told of the message it just sent to the other', async () => {
    const mini = await claude.checkIn('Claude Code', { computer: 'Mac mini' });
    const cloud = await claude.checkIn('Claude Code', { computer: 'Cloud' });
    const send = { agent: cloud.you, to: mini.you, text: 'Leave the approval to Will.' };
    expect(await claude.told('message_agents', send)).toBeUndefined();
    expect(await claude.told('list_projects')).toContain(`1 unread message for "${mini.you}"`);
    // Its own mail it still hears of.
    await claude.call('message_agents', { agent: mini.you, to: cloud.you, text: 'Will do.' });
    expect(await claude.told('message_agents', send)).toContain(`for "${cloud.you}"`);
  });

  it('are not told at every call of mail for one that has stopped', async () => {
    const mini = await claude.checkIn('Claude Code', { computer: 'Mac mini' });
    const cloud = await claude.checkIn('Claude Code', { computer: 'Cloud' });
    await claude.send(cloud.you, 'The build is red.', { to: mini.you });
    expect(await claude.told('list_projects')).toContain('Only if you checked in as that agent');
    const quiet = (computer: string, ms: number) => testEnv.DB.prepare('UPDATE agent_presence SET seen_at = ? WHERE computer = ?').bind(Date.now() - ms, computer).run();
    await quiet('Mac mini', 2 * ACTIVE_MS);
    expect(await claude.told('list_projects')).toBeUndefined();
    // A session that opens may be that agent coming back.
    expect(await claude.told('resume_work')).toMatch(/1 unread message for "Claude Code · Mac mini".* If that is you, call check_in/);
    // Alone on the connection for hours, it is told in the middle of its work too.
    await quiet('Cloud', 5 * 60 * 60 * 1000);
    expect(await claude.told('list_projects')).toContain(`1 unread message for "${mini.you}"`);
  });
});

describe('one agent on two connections, as the command line’s hook and the app’s own tools make it', () => {
  it('is listed once, given each message once, and never its own', async () => {
    const hook = await claude.checkIn('Claude Code · api', { computer: 'Mac mini', workspace: 'acme/api' });
    await codex.checkIn(hook.you, { doing: 'Fixing sync' });
    const other = await claude.checkIn('Codex', { computer: 'Laptop', workspace: 'acme/api' });
    expect(other.agents).toMatchObject([{ agent: hook.you, doing: 'Fixing sync', workspace: 'acme/api' }]);

    const sent = await claude.send(other.you, 'Lock first.', { to: hook.you });
    expect(sent.reaches).toHaveLength(1);
    expect((await claude.checkIn('Claude Code · api', { computer: 'Mac mini' })).messages).toMatchObject([{ text: 'Lock first.' }]);
    expect(await codex.told('list_projects')).toBeUndefined();
    expect((await codex.checkIn(hook.you)).messages).toEqual([]);

    await codex.send(hook.you, 'Done.', { to: 'everyone' });
    const again = await claude.checkIn('Claude Code · api', { computer: 'Mac mini' });
    expect(again.messages).toEqual([]);
    expect(again.agents.map((one) => one.agent)).toEqual([other.you]);
  });

  it('is not mixed up with the same agent on another computer', async () => {
    const mini = await claude.checkIn('Claude Code · api', { computer: 'Mac mini', workspace: 'acme/api' });
    const laptop = await codex.checkIn('Claude Code · api', { computer: 'Laptop', workspace: 'acme/api' });
    expect(laptop.agents.map((one) => one.agent)).toEqual([mini.you]);
    await claude.send(mini.you, 'Yours is the parser.', { to: laptop.you });
    expect((await claude.checkIn(mini.you)).messages).toEqual([]);
    expect((await codex.checkIn(laptop.you)).messages).toMatchObject([{ text: 'Yours is the parser.' }]);
  });

  it('keeps the project it named when the other connection knows only the workspace', async () => {
    const now = Date.now();
    await testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('f1', ?, 'Billing', ?, ?)`).bind(USER, now, now).run();
    const mini = await claude.checkIn('Claude Code', { computer: 'Mac mini', workspace: 'acme/api', project: 'Billing' });
    await codex.checkIn(mini.you, { workspace: 'acme/api' });
    expect((await claude.checkIn('Codex', { computer: 'Laptop' })).agents).toMatchObject([{ agent: mini.you, project: 'Billing' }]);
  });

  it('keeps messages unread until told how far they were passed on', async () => {
    const mini = await claude.checkIn('Claude Code', { computer: 'Mac mini' });
    const laptop = await codex.checkIn('Codex', { computer: 'Laptop' });
    const first = await claude.send(mini.you, 'One.', { to: laptop.you });
    await claude.send(mini.you, 'Two.', { to: laptop.you });
    expect((await codex.checkIn(laptop.you, { read_to: 0 })).messages).toHaveLength(2);
    expect((await codex.checkIn(laptop.you, { read_to: first.id })).messages).toHaveLength(2);
    expect((await codex.checkIn(laptop.you)).messages).toMatchObject([{ text: 'Two.' }]);
  });

  it('leaves two of one name apart when neither says its computer', async () => {
    await claude.checkIn('Reviewer', {});
    await codex.checkIn('Reviewer', {});
    await claude.send('Reviewer', 'Hello.', { to: 'everyone' });
    expect((await codex.checkIn('Reviewer', {})).messages).toMatchObject([{ text: 'Hello.' }]);
  });
});

describe('an app that still shows the list of tools from before check_in', () => {
  const connected = (at: number) => testEnv.DB.prepare('UPDATE mcp_tokens SET created_at = ?').bind(at).run();

  it('is told how to get them, once a session starts, until an agent has checked in from it', async () => {
    await connected(Date.UTC(2026, 11, 1));
    expect(await claude.told('resume_work', { topic: 'the build' })).toContain('refresh its tools');
    expect(await claude.told('list_projects')).toBeUndefined();
    await claude.checkIn('Claude Code', { computer: 'Mac mini' });
    expect(await claude.told('resume_work', { topic: 'the build' }) ?? '').not.toContain('refresh its tools');
  });

  it('is not told when it connected since', async () => {
    await connected(Date.UTC(2027, 0, 2));
    expect(await claude.told('resume_work', { topic: 'the build' }) ?? '').not.toContain('refresh its tools');
  });
});

describe('messages', () => {
  it('wait for an agent that has not checked in yet', async () => {
    const sent = await claude.send('Claude Code', 'Start with the parser.', { to: 'Linux laptop' });
    expect(sent.reaches).toEqual([]);
    expect(sent.note).toContain('NOT DELIVERED YET');
    // Which apps are connected at all, so "not started" can be told from "not connected".
    await codex.call('list_projects');
    expect((await claude.checkIn('Claude Code')).connected_not_checked_in).toMatchObject([{ connection: 'Codex' }]);
    expect((await codex.checkIn('Codex', { computer: 'Mac mini' })).messages).toEqual([]);
    expect((await codex.checkIn('Codex', { computer: 'Linux laptop' })).messages).toHaveLength(1);
  });

  it('are sent once when a reply is lost', async () => {
    const args = { to: 'everyone', request_id: 'request-1' };
    const first = await claude.send('Claude Code', 'Hello.', args);
    expect(await claude.send('Claude Code', 'Hello.', args)).toMatchObject({ id: first.id, replayed: true });
    await expect(claude.send('Claude Code', 'Different.', args)).rejects.toThrow('already used');
  });

  it('come a page at a time, none lost', async () => {
    for (let i = 0; i < 25; i += 1) await sendMessage(db, USER, { person: 'Will' }, { text: `m${i}`, to: 'everyone' });
    const first = await codex.checkIn('Codex');
    const second = await codex.checkIn('Codex');
    expect([...first.messages, ...second.messages].map((one) => one.text)).toEqual(Array.from({ length: 25 }, (_, i) => `m${i}`));
  });

  it('are found past hundreds between other agents, also while waiting', async () => {
    const connection = { id: 'c1', name: 'Codex' };
    await testEnv.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 450) INSERT INTO agent_mail (user_id, sender, recipient, text, created_at) SELECT ?, 'A', 'Gemini', 'x', ? FROM n`).bind(USER, Date.now()).run();
    let clock = Date.now();
    const waited = await checkIn(db, USER, connection, { agent: 'Codex', waitSec: 50 }, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await sendMessage(db, USER, { person: 'Will' }, { text: 'Yours.', to: 'Codex' }, clock);
      },
    });
    expect(waited.messages.map((one) => one.text)).toEqual(['Yours.']);
  });

  it('are announced when newer ones between others bury them, and a look goes only so far at once', async () => {
    await codex.checkIn('Codex');
    await sendMessage(db, USER, { person: 'Will' }, { text: 'First.', to: 'Codex' });
    const others = (count: number) =>
      testEnv.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO agent_mail (user_id, sender, recipient, text, created_at) SELECT ?, 'A', 'Gemini', 'x', ? FROM n`).bind(count, USER, Date.now()).run();
    await others(1100);
    expect(await codex.told('list_projects')).toContain('1+ unread messages for "Codex" from "Will"');
    await sendMessage(db, USER, { person: 'Will' }, { text: 'Last.', to: 'Codex' });
    const first = await codex.checkIn('Codex');
    expect(first).toMatchObject({ messages: [{ text: 'First.' }], more_messages: true });
    expect(await codex.checkIn('Codex')).toMatchObject({ messages: [{ text: 'Last.' }] });
  });

  it('end a wait as soon as one comes', async () => {
    const connection = { id: 'c1', name: 'Codex' };
    let clock = Date.now();
    const waited = await checkIn(db, USER, connection, { agent: 'Codex', waitSec: 50 }, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await sendMessage(db, USER, { person: 'Will' }, { text: 'Go.' }, clock);
      },
    });
    expect(waited).toMatchObject({ changed: true, messages: [{ from: 'Will', from_user: true, text: 'Go.' }] });
  });

  it('stay with their account, need write access, refuse secrets and go when the user deletes them', async () => {
    const stranger = await Client.connect('Claude', ['read', 'write'], OTHER);
    const sent = await claude.send('Claude Code', 'Private.', { to: 'everyone' });
    expect(await stranger.checkIn('Claude Code 2')).toMatchObject({ messages: [], agents: [] });
    await expect(stranger.send('X', 'Hi', { reply_to: sent.id })).rejects.toThrow('no message');
    const reader = await Client.connect('Reader', ['read']);
    await expect(reader.checkIn('Reader')).rejects.toThrow('write access');
    expect((await reader.rpc('initialize')).instructions).not.toContain('check_in once');
    await expect(claude.send('Claude Code', 'password: hunter2')).rejects.toThrow('password');
    await deleteMessage(db, OTHER, sent.id);
    expect((await room(db, USER)).messages).toHaveLength(1);
    await deleteMessage(db, USER, sent.id);
    expect((await room(db, USER)).messages).toEqual([]);
  });

  it('show the person who has read each, and where an agent is and what it holds', async () => {
    await testEnv.DB.prepare(`UPDATE mcp_tokens SET computer_id = 'cmp_mini', computer = 'Mac mini' WHERE name LIKE 'Claude%'`).run();
    await claude.checkIn('Claude Code', { computer: 'Mac mini' });
    await codex.checkIn('Codex');
    const { id } = await claude.call<{ id: string }>('open_ticket', { agent: 'Claude Code · Mac mini', title: 'Fix the lock', brief: 'It sticks.' });
    await claude.call('claim_ticket', { agent: 'Claude Code · Mac mini', id });
    await claude.send('Claude Code · Mac mini', 'The lock is the cause.', { to: 'everyone' });
    const before = await room(db, USER);
    expect(before.messages).toMatchObject([{ read_by: [], waiting_for: ['Codex'] }]);
    const by = (name: string) => before.agents.find((agent) => agent.agent === name);
    expect(by('Claude Code · Mac mini')).toMatchObject({ computer_id: 'cmp_mini', unread: 0, tasks: [{ id, title: 'Fix the lock' }] });
    expect(by('Codex')).toMatchObject({ computer_id: null, unread: 1, tasks: [] });
    await codex.checkIn('Codex');
    const after = await room(db, USER);
    expect(after.messages).toMatchObject([{ read_by: ['Codex'], waiting_for: [] }]);
    expect(after.agents.every((agent) => agent.unread === 0)).toBe(true);
    // Cut off, it is still that computer's.
    await testEnv.DB.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE computer_id = 'cmp_mini'`).bind(Date.now()).run();
    expect((await room(db, USER)).agents.find((agent) => agent.agent === 'Claude Code · Mac mini')?.computer_id).toBe('cmp_mini');
  });

  it('are not announced to a connection that acts only when asked', async () => {
    await codex.checkIn('Codex');
    await testEnv.DB.prepare(`UPDATE mcp_tokens SET agent_mode = 'manual'`).run();
    await claude.send('Claude Code', 'Hello.', { to: 'everyone' });
    expect(await codex.told('list_projects')).toBeUndefined();
    expect((await codex.rpc('initialize')).instructions).not.toContain('check_in once');
    expect((await codex.checkIn('Codex')).messages).toHaveLength(1);
  });

  it('work over the REST API too, which the command line uses', async () => {
    await codex.checkIn('Codex', { computer: 'Linux laptop' });
    const api = (path: string, body: object) =>
      mcpWorker.fetch(
        new Request(`https://mcp.eavesy.com/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${claude.token}` }, body: JSON.stringify(body) }),
        { DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET } as unknown as Parameters<typeof mcpWorker.fetch>[1],
      );
    const seen = await (await api('/agents/check-in', { agent: 'CLI', computer: 'mini' })).json();
    expect(seen).toMatchObject({ you: 'CLI · mini', agents: [{ agent: 'Codex · Linux laptop' }] });
    const sent = await api('/agents/messages', { agent: 'CLI · mini', text: 'Hi', to: 'Codex' });
    expect(sent.status).toBe(201);
    expect((await codex.checkIn('Codex · Linux laptop')).messages).toMatchObject([{ from: 'CLI · mini', text: 'Hi' }]);
  });

  it('reach a computer without Node through its hook, and stay unread until it has printed them', async () => {
    const hook = async (fields: Record<string, string>) =>
      mcpWorker.fetch(
        new Request('https://mcp.eavesy.com/v1/agents/hook', { method: 'POST', headers: { authorization: `Bearer ${claude.token}` }, body: new URLSearchParams(fields) }),
        { DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET } as unknown as Parameters<typeof mcpWorker.fetch>[1],
      );
    const me = { app: 'claude', event: 'UserPromptSubmit', computer: 'Mini', folder: 'api', workspace: '' };
    expect(await (await hook(me)).text()).toBe('0\n\n');
    const { id } = await codex.send('Codex', 'Lock "first".\nThen go.', { to: 'Mini' });
    for (let i = 0; i < 2; i++) {
      const [last, out] = (await (await hook(me)).text()).split('\n');
      expect(last).toBe(String(id));
      const { hookEventName, additionalContext } = JSON.parse(out).hookSpecificOutput;
      expect(hookEventName).toBe('UserPromptSubmit');
      expect(additionalContext).toContain('Lock "first".\nThen go.');
      expect(additionalContext).toContain('as "Claude Code · api · Mini"');
      // There is no command to answer with there.
      expect(additionalContext).not.toContain('agents send');
    }
    await hook({ ...me, read_to: String(id) });
    expect(await (await hook(me)).text()).toBe('0\n\n');
    expect(await (await hook({ ...me, event: 'SessionStart' })).text()).toContain('you are checked in as');
    expect((await hook({ ...me, app: 'other' })).status).toBe(400);
  });

  it('put the way agents reach each other first in the instructions', async () => {
    const { instructions } = await claude.rpc('initialize');
    expect(instructions.slice(0, 200)).toContain('check_in');
  });
});
