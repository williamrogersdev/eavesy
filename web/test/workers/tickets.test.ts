// Tickets as another system sees them: the REST API, links that never make a ticket twice, and the events sent
// for each change, against a real D1. What leaks or loops here would do it in someone else's tracker.
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import * as mcpRepo from '../../src/db/repo/mcp';
import * as schema from '../../src/db/schema';

const testEnv = env as unknown as { DB: D1Database; AUDIO_BUCKET: R2Bucket; TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const db = drizzle(testEnv.DB, { schema });
const run = (sql: string, ...values: unknown[]) => testEnv.DB.prepare(sql).bind(...values).run();

interface Sent {
  endpointId: string;
  event: { id: string; type: string; data: { id: string; change: string; text: string; status: string; link: unknown; by: { agent: string } } };
}
const sent: Sent[] = [];
const events = (endpointId: string) => sent.filter((message) => message.endpointId === endpointId).map((message) => `${message.event.type}:${message.event.data.change}`);

interface Ticket {
  id: string;
  status: string;
  existing?: true;
  claim_id?: string;
  link?: { system: string; key: string; url: string | null };
  log: { kind: string; text: string; refs?: { id: string; kind: string }[] }[];
}

async function key(userId: string, name: string, scopes: ('read' | 'write')[] = ['read', 'write']) {
  const { rawToken, id } = await mcpRepo.mintToken(db, { userId, name, scopes });
  const call = async <T = Ticket>(method: string, path: string, body?: Record<string, unknown>) => {
    const response = await mcpWorker.fetch(
      new Request(`https://mcp.eavesy.com/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
        body: body && JSON.stringify({ agent: name, ...body }),
      }),
      { DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, AI: {}, VECTORIZE: {}, PROCESSING_QUEUE: { send: async (message: Sent) => void sent.push(message) } } as unknown as Parameters<typeof mcpWorker.fetch>[1],
    );
    return { status: response.status, body: (await response.json()) as T };
  };
  return { id, call, open: (args: Record<string, unknown> = {}) => call('POST', '/tickets', { title: 'Fix login', brief: 'Safari signs people out.', ...args }) };
}

const hook = (id: string, userId: string, tokenId: string | null = null) =>
  run(
    `INSERT INTO webhook_endpoints (id, user_id, url, description, secret, events_json, created_at, updated_at, failed_events, created_by_token_id)
     VALUES (?, ?, 'https://example.com/hook', '', 'whsec_test', '["ticket.opened","ticket.commented","ticket.updated","ticket.closed"]', 1, 1, 0, ?)`,
    id, userId, tokenId,
  );

const LINK = { system: 'linear', key: 'ENG-12', url: 'https://linear.app/acme/issue/ENG-12' };

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  sent.length = 0;
  for (const table of ['webhook_outbox', 'webhook_endpoints', 'agent_task_entries', 'agent_tasks', 'agent_presence', 'captures', 'project_members', 'team_members', 'teams', 'rate_limits', 'mcp_tokens', 'folders', 'users']) await run(`DELETE FROM ${table}`);
  for (const id of ['ana', 'ben', 'eve']) await run(`INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES (?, 'whisper', 'en', 0, 1, 1)`, id);
  // Ana and Ben share a project. Eve is in the team, and in no project.
  await run(`INSERT INTO teams (id, name, created_by, created_at, updated_at) VALUES ('team', 'Acme', 'ana', 1, 1)`);
  for (const [id, role] of [['ana', 'owner'], ['ben', 'member'], ['eve', 'member']]) await run(`INSERT INTO team_members (team_id, user_id, role, created_at) VALUES ('team', ?, ?, 1)`, id, role);
  await run(`INSERT INTO folders (id, user_id, name) VALUES ('site', 'ana', 'Website')`);
  for (const [id, role] of [['ana', 'manage'], ['ben', 'work']]) await run(`INSERT INTO project_members (folder_id, user_id, team_id, role, created_at) VALUES ('site', ?, 'team', ?, 1)`, id, role);
});

it('are opened, commented on with a screenshot, and closed without a claim', async () => {
  const ana = await key('ana', 'Script');
  await run(`INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, created_at, updated_at) VALUES ('shot', 'ana', 'image', 'screenshot', 'desktop', 'Login page', 'k', 'image/png', 3, 1, 1)`);
  const opened = await ana.open();
  expect(opened).toMatchObject({ status: 201, body: { status: 'open' } });
  const path = `/tickets/${opened.body.id}`;
  expect((await ana.call('POST', `${path}/comments`, { text: 'It looks like this.', refs: ['shot'] })).status).toBe(201);
  expect((await ana.call('POST', `${path}/updates`, { action: 'done', text: 'Fixed the cookie.' })).body.status).toBe('done');
  const read = await ana.call('GET', path);
  expect(read.body.log.map((entry) => entry.kind)).toEqual(['created', 'note', 'done']);
  expect(read.body.log[1].refs).toMatchObject([{ id: 'shot', kind: 'image' }]);
});

it('can only be closed by the holder while someone holds them', async () => {
  const [ana, other] = [await key('ana', 'Codex'), await key('ana', 'Claude Code')];
  const { id } = (await ana.open()).body;
  const { claim_id } = (await ana.call('POST', `/tickets/${id}/claim`, {})).body;
  expect((await other.call('POST', `/tickets/${id}/updates`, { action: 'done', text: 'Done?' })).status).toBe(409);
  expect((await ana.call('POST', `/tickets/${id}/updates`, { action: 'done', text: 'Done.', claim_id })).body.status).toBe('done');
});

it('are never made twice for one link, however often and at once it is sent', async () => {
  const sync = await key('ana', 'Linear sync');
  const all = await Promise.all(Array.from({ length: 6 }, () => sync.open({ link: LINK })));
  expect(new Set(all.map((answer) => answer.body.id)).size).toBe(1);
  expect(all.filter((answer) => answer.status === 201)).toHaveLength(1);
  const again = await sync.open({ link: { ...LINK, system: 'Linear' } });
  expect(again).toMatchObject({ status: 200, body: { existing: true, link: LINK } });
  const found = await sync.call<{ tickets: Ticket[] }>('GET', '/tickets?link_system=linear&link_key=ENG-12');
  expect(found.body.tickets.map((ticket) => ticket.id)).toEqual([all[0].body.id]);
});

it('take a link later, and keep it from another ticket', async () => {
  const sync = await key('ana', 'Linear sync');
  const [one, two] = [(await sync.open()).body, (await sync.open()).body];
  expect((await sync.call('POST', `/tickets/${one.id}/comments`, { text: 'Now in Linear.', link: LINK })).body.link).toEqual(LINK);
  expect((await sync.call('POST', `/tickets/${two.id}/comments`, { text: 'This too.', link: LINK })).status).toBe(409);
  expect((await sync.call('POST', `/tickets/${one.id}/comments`, { text: 'Moved.', link: { system: 'linear', key: 'ENG-13' } })).status).toBe(409);
  expect((await sync.call('GET', `/tickets/${two.id}`)).body.log).toHaveLength(1);
});

it('end when the system that runs them says so, whoever holds them, and no other key can', async () => {
  const [sync, agent, other] = [await key('ana', 'Linear sync'), await key('ana', 'Codex'), await key('ana', 'Script')];
  const { id } = (await sync.open({ link: LINK })).body;
  const { claim_id } = (await agent.call('POST', `/tickets/${id}/claim`, {})).body;
  expect((await other.call('POST', `/tickets/${id}/updates`, { action: 'cancel', text: 'No.' })).status).toBe(409);
  expect((await sync.call('POST', `/tickets/${id}/updates`, { action: 'done', text: 'Closed in Linear.' })).body.status).toBe('done');
  expect((await agent.call('POST', `/tickets/${id}/updates`, { action: 'progress', text: 'Still going.', claim_id })).status).toBe(409);
});

it('refuse a link that is not a web address, a read-only key, and an unknown item', async () => {
  const [ana, reader] = [await key('ana', 'Script'), await key('ana', 'Reader', ['read'])];
  expect((await ana.open({ link: { ...LINK, url: 'javascript:alert(1)' } })).status).toBe(400);
  expect((await ana.open({ link: { system: 'linear' } })).status).toBe(400);
  expect((await ana.open({ refs: ['nope'] })).status).toBe(404);
  expect((await reader.open()).status).toBe(403);
});

it('tell other systems of each change that landed, and never a key what it did itself', async () => {
  const [sync, agent] = [await key('ana', 'Linear sync'), await key('ana', 'Codex')];
  await hook('hook_sync', 'ana', sync.id);
  await hook('hook_settings', 'ana');
  const { id } = (await sync.open({ link: LINK })).body;
  const { claim_id } = (await agent.call('POST', `/tickets/${id}/claim`, {})).body;
  await agent.call('POST', `/tickets/${id}/comments`, { text: 'Found it.' });
  // Refused, so nobody hears of it.
  await agent.call('POST', `/tickets/${id}/updates`, { action: 'done', text: 'Not mine.', claim_id: 'wrong' });
  await agent.call('POST', `/tickets/${id}/updates`, { action: 'done', text: 'Fixed.', claim_id });
  expect(events('hook_sync')).toEqual(['ticket.updated:claimed', 'ticket.commented:note', 'ticket.closed:done']);
  expect(events('hook_settings')).toEqual(['ticket.opened:created', 'ticket.updated:claimed', 'ticket.commented:note', 'ticket.closed:done']);
  expect(sent[0].event.data).toMatchObject({ id, text: 'Safari signs people out.', link: LINK, by: { agent: 'Linear sync' } });
  expect(await testEnv.DB.prepare('SELECT count(*) AS n FROM webhook_outbox').first('n')).toBe(0);
});

it('cross accounts only inside a project both are in', async () => {
  const [ana, ben, eve] = [await key('ana', 'Ana sync'), await key('ben', 'Ben agent'), await key('eve', 'Eve agent')];
  for (const user of ['ana', 'ben', 'eve']) await hook(`hook_${user}`, user);
  const shared = (await ana.open({ project: 'Website', link: LINK })).body;
  const own = (await ana.open({ title: 'Private' })).body;
  expect(events('hook_ben')).toEqual(['ticket.opened:created']);
  expect(events('hook_eve')).toEqual([]);

  // Ben's side sends the same ticket, and gets Ana's.
  expect((await ben.open({ project: 'Website', link: LINK })).body).toMatchObject({ id: shared.id, existing: true });
  expect((await ben.call('POST', `/tickets/${shared.id}/comments`, { text: 'On it.' })).status).toBe(201);
  expect(events('hook_ana')).toContain('ticket.commented:note');
  expect((await ben.call('GET', `/tickets/${own.id}`)).status).toBe(404);
  expect((await eve.call('GET', `/tickets/${shared.id}`)).status).toBe(404);
  // Eve's account can't see it, so the same link there is a ticket of her own.
  expect((await eve.open({ link: LINK })).status).toBe(201);
});

it('gives an overview of every project over the API', async () => {
  const ana = await key('ana', 'Script');
  await ana.open({ project: 'Website' });
  const seen = await ana.call<{ projects: unknown[]; open: Ticket[] }>('GET', '/tickets/overview');
  expect(seen.status).toBe(200);
  expect(seen.body.projects).toEqual([{ project_id: 'site', project: 'Website', needs_you: 0, blocked: 0, working: 0, quiet: 0, open: 1, closed: 0 }]);
  expect(seen.body.open).toHaveLength(1);
});

it('names what the user already has on a ticket when it is claimed, and never a teammate’s private items', async () => {
  const [ana, ben] = [await key('ana', 'Claude Code'), await key('ben', 'Codex')];
  const capture = (id: string, userId: string, title: string) =>
    run(`INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, created_at, updated_at) VALUES (?, ?, 'image', 'screenshot', 'desktop', ?, ?, 'image/png', 3, 1, 1)`, id, userId, title, id);
  await capture('cap_shot', 'ana', 'Safari checkout button hidden');
  await capture('cap_other', 'ana', 'Checkout receipts folder');
  await capture('cap_bens', 'ben', 'Safari checkout from Ben');
  const opened = await ana.open({ title: 'Checkout button missing on Safari', project: 'Website' });
  type Claimed = Ticket & { related?: { id: string; kind: string; title: string }[] };
  const byBen = await ben.call<Claimed>('POST', `/tickets/${opened.body.id}/claim`, {});
  expect(byBen.body.related?.map((item) => item.id)).toEqual(['cap_bens']);
  await ben.call('POST', `/tickets/${opened.body.id}/updates`, { action: 'handoff', text: 'Yours.', claim_id: byBen.body.claim_id });
  const byAna = await ana.call<Claimed>('POST', `/tickets/${opened.body.id}/claim`, {});
  // Two shared words, not one.
  expect(byAna.body.related).toMatchObject([{ id: 'cap_shot', kind: 'image', title: 'Safari checkout button hidden' }]);
});

it('gives one outside ticket to one of two updates at once, and says a saved change was saved when sending fails', async () => {
  const ana = await key('ana', 'Script');
  const [one, two] = [await ana.open(), await ana.open({ title: 'Other' })];
  const both = await Promise.all([one, two].map((ticket) => ana.call('POST', `/tickets/${ticket.body.id}/updates`, { action: 'note', text: 'Linked.', link: LINK })));
  expect(both.map((answer) => answer.status).sort()).toEqual([200, 409]);

  const { createTask } = await import('../../src/server/agent-tasks');
  await hook('ana-hook', 'ana');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const made = await createTask(db, 'ana', { kind: 'agent', name: 'A', connection: 'A', connectionId: ana.id }, { title: 'Saved', brief: 'b' }, { notify: () => Promise.reject(new Error('down')) });
  expect(made.title).toBe('Saved');
});

it('keep what a person settled in their exact words, tell whoever asked, and offer it before it is asked again', async () => {
  const [asker, other] = [await key('ana', 'Codex'), await key('ana', 'Claude Code')];
  type Settled = Ticket & { said?: { words: string; recorded_by?: string }; replaced_by?: string; claimable: boolean; already_said?: { id: string }[] };
  const words = 'Ship it Friday.\nNot before “QA” signs off!';
  const asked = await asker.call<Settled>('POST', '/tickets', { kind: 'question', title: 'When does the checkout release ship?', brief: 'It is ready.', for_agent: 'user' });
  expect(asked.body).toMatchObject({ kind: 'question', claimable: false });
  const overview = await asker.call<{ needs_you: Ticket[]; open: Ticket[] }>('GET', '/tickets/overview');
  expect([overview.body.needs_you.map((one) => one.id), overview.body.open]).toEqual([[asked.body.id], []]);
  const answered = await other.call<Settled>('POST', `/tickets/${asked.body.id}/updates`, { agent: 'Claude', action: 'answer', text: 'Friday, after QA.', said: { words, source: 'chat' } });
  expect(answered.body).toMatchObject({ status: 'done', said: { words, recorded_by: 'Claude' } });
  const mail = await testEnv.DB.prepare('SELECT recipient, text FROM agent_mail WHERE task_id = ?').bind(asked.body.id).all<{ recipient: string; text: string }>();
  expect(mail.results).toHaveLength(1);

  const again = await asker.call<Settled>('POST', '/tickets', { kind: 'question', title: 'Ship the checkout release now?', brief: 'Again.' });
  expect(again.body.already_said?.map((one) => one.id)).toEqual([asked.body.id]);

  // Of two that replace it at once, one does. The old one is no longer offered.
  const change = (title: string) => other.call<Settled>('POST', '/tickets', { agent: 'Claude', kind: 'decision', title, brief: 'Checkout release', said: { words: 'Monday instead.' }, replaces: asked.body.id });
  const both = await Promise.all([change('Checkout ships Monday'), change('Checkout ships on Monday')]);
  expect(both.map((one) => one.status).sort()).toEqual([201, 409]);
  const now = both.find((one) => one.status === 201)!.body;
  const held = await asker.call<{ tickets: Settled[] }>('GET', '/tickets?kind=decision');
  expect(held.body.tickets.map((one) => one.id)).toEqual([now.id]);
  expect((await asker.call<Settled>('GET', `/tickets/${asked.body.id}`)).body.replaced_by).toBe(now.id);
});

it('refuse a decision without the words, and an answer to what is no question', async () => {
  const ana = await key('ana', 'Codex');
  expect((await ana.open({ kind: 'decision' })).status).toBe(400);
  expect((await ana.open({ said: { words: 'Yes.' } })).status).toBe(400);
  const work = await ana.open();
  expect((await ana.call('POST', `/tickets/${work.body.id}/updates`, { action: 'answer', text: 'Yes.' })).status).toBe(409);
  expect((await ana.open({ kind: 'decision', said: { words: 'Yes.' }, replaces: work.body.id })).status).toBe(409);
});

it('keep a decision in a private project from a teammate', async () => {
  const [ana, ben] = [await key('ana', 'Codex'), await key('ben', 'Codex')];
  await ana.open({ kind: 'decision', title: 'Checkout price stays private', brief: 'b', said: { words: 'Keep the price private.' } });
  expect((await ben.call<{ tickets: Ticket[] }>('GET', '/tickets?kind=decision&status=all')).body.tickets).toEqual([]);
  expect((await ben.open({ kind: 'question', title: 'Is the checkout price private?' })).body).not.toHaveProperty('already_said');
});
