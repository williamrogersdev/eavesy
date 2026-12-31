/** Connecting a computer (server/computers.ts), from the script's request to the agents' calls. */
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler, insertUser, testEnv } from './support';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import { Route as ComputersRoute } from '../../src/routes/api/computers/index';
import { Route as LinkRoute } from '../../src/routes/api/computers/link';
import { Route as TokensRoute } from '../../src/routes/api/mcp-tokens';
import type { Computer } from '../../src/server/computers';

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
}));

const SITE = 'https://eavesy.com';
const env = () => ({ DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, AI: {}, VECTORIZE: {} }) as unknown as Parameters<typeof mcpWorker.fetch>[1];
let ip = 0;
let seq = 0;

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});
beforeEach(async () => {
  actor.userId = await user();
});
async function user() {
  const id = `user_pc_${Date.now()}_${++seq}`;
  await insertUser(id);
  return id;
}

/** What the script sends and reads: a form in, `name value` lines out. */
async function script(form: Record<string, string>) {
  const response = await handler(LinkRoute, 'POST')({ request: new Request(`${SITE}/api/computers/link`, { method: 'POST', headers: { 'cf-connecting-ip': `198.51.100.${++ip % 250}` }, body: new URLSearchParams(form).toString() }), params: {} });
  const lines = (await response.text()).trimEnd().split('\n').map((line): [string, string] => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)]);
  return Object.fromEntries(lines) as Record<string, string>;
}
const start = async (computerId: string, name = 'macmini.lan', apps = 'claude-code codex cli') => {
  const form = { computer_id: computerId, name, platform: 'macos', apps };
  const response = await script(form);
  return { link: response.code, secret: response.secret, url: response.url };
};
const web = (method: 'GET' | 'PATCH', code: string, body?: unknown, origin = SITE) =>
  handler(LinkRoute, method)({ request: new Request(`${SITE}/api/computers/link${body ? '' : `?code=${code}`}`, { method, headers: { 'content-type': 'application/json', origin }, ...(body ? { body: JSON.stringify({ code, ...body }) } : {}) }), params: {} });
async function connect(computerId: string, access = 'notes', name = 'Mac mini') {
  const { link, secret } = await start(computerId);
  expect((await web('PATCH', link, { access, name })).status).toBe(200);
  return script({ secret });
}
const computers = async () => (await handler(ComputersRoute, 'GET')({ request: new Request(`${SITE}/api/computers`), params: {} })).json<Computer[]>();
async function call(key: string, name: string, args: Record<string, unknown> = {}) {
  const response = await mcpWorker.fetch(new Request('https://mcp.eavesy.com/', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), env());
  if (response.status !== 200) return { status: response.status };
  const { result } = await response.json<{ result: { isError?: boolean; content: { text: string }[] } }>();
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
}

describe('connecting a computer', () => {
  it('names the computer on each of its sign-ins, so the app can tell when one connected', async () => {
    await connect(crypto.randomUUID());
    const listed = await (await handler(TokensRoute, 'GET')({ request: new Request(`${SITE}/api/mcp-tokens`), params: {} })).json<{ name: string; computer: string | null }[]>();
    expect(listed.map((one) => [one.name, one.computer]).sort()).toEqual([['Claude Code on Mac mini', 'Mac mini'], ['Codex on Mac mini', 'Mac mini'], ['Eavesy command line on Mac mini', 'Mac mini']]);
  });

  it('gives each agent its own key after one yes, once', async () => {
    const { link, secret, url } = await start(crypto.randomUUID());
    expect(url).toBe(`${SITE}/connect/computer?code=${link}`);
    expect(await script({ secret })).toMatchObject({ status: 'waiting' });
    expect(await (await web('GET', link)).json()).toMatchObject({ name: 'macmini.lan', apps: ['Claude Code', 'Codex', 'Eavesy command line'], status: 'waiting' });
    expect((await web('PATCH', link, { access: 'notes', name: 'Mac mini' })).status).toBe(200);
    const [one, two] = await Promise.all([script({ secret }), script({ secret })]);
    const got = one.status === 'done' ? one : two;
    expect([one.status, two.status].sort()).toEqual(['done', 'expired']);
    expect(got.name).toBe('Mac mini');
    expect(new Set([got['key-claude-code'], got['key-codex'], got['key-cli']]).size).toBe(3);
    // The keys are kept as hashes only.
    const kept = JSON.stringify((await testEnv.DB.prepare('SELECT * FROM computer_links').all()).results) + JSON.stringify((await testEnv.DB.prepare('SELECT * FROM mcp_tokens').all()).results);
    expect(kept).not.toContain(got['key-codex']);
    expect(kept).not.toContain(secret);
    expect(await (await web('GET', link)).json()).toMatchObject({ status: 'done' });

    // An agent that does not say where it is, is known by its computer.
    expect(await call(got['key-codex'], 'check_in', { agent: 'Codex' })).toMatchObject({ you: 'Codex · Mac mini' });
    const claude = await call(got['key-claude-code'], 'check_in', { agent: 'Claude Code', computer: 'Studio' });
    expect(claude).toMatchObject({ you: 'Claude Code · Studio', agents: [{ agent: 'Codex · Mac mini' }] });
    expect(await call(got['key-codex'], 'get_account_info')).toMatchObject({
      connection: { name: 'Codex on Mac mini', computer: 'Mac mini', access: ['read', 'write'] },
      computers: [{ name: 'Mac mini', connected: true, agents: ['Claude Code', 'Codex', 'Eavesy command line'] }],
    });
  });

  it('gives nothing to someone who only has the link, and only the signed-in person can answer', async () => {
    const { link, secret } = await start(crypto.randomUUID());
    expect((await web('PATCH', link, { access: 'notes' }, 'https://evil.example')).status).toBe(403);
    expect(await script({ secret: `cl_${'0'.repeat(64)}` })).toMatchObject({ status: 'expired' });
    const me = actor.userId;
    actor.userId = null;
    expect((await web('GET', link)).status).toBe(401);
    expect((await web('PATCH', link, { access: 'notes' })).status).toBe(401);
    actor.userId = me;
    expect((await web('PATCH', link, { access: 'deny' })).status).toBe(200);
    expect(await script({ secret })).toMatchObject({ status: 'denied' });
    // Answered is answered, for this person and any other.
    expect((await web('PATCH', link, { access: 'notes' })).status).toBe(404);
    actor.userId = await user();
    expect((await web('GET', link)).status).toBe(404);
  });

  it('can be collected again when it failed half way', async () => {
    const { link, secret } = await start(crypto.randomUUID());
    await web('PATCH', link, { access: 'notes' });
    await testEnv.DB.prepare("CREATE TRIGGER fail_codex BEFORE INSERT ON mcp_tokens WHEN NEW.app = 'codex' BEGIN SELECT RAISE(ABORT, 'down'); END").run();
    await expect(script({ secret })).rejects.toThrow();
    await testEnv.DB.prepare('DROP TRIGGER fail_codex').run();
    const keys = await script({ secret });
    expect(keys.status).toBe('done');
    expect(await call(keys['key-claude-code'], 'recent')).not.toHaveProperty('status');
    const live = await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL').bind(actor.userId).first<{ n: number }>();
    expect(live?.n).toBe(3);
  });

  it('runs out', async () => {
    const { link, secret } = await start(crypto.randomUUID());
    await web('PATCH', link, { access: 'notes' });
    await testEnv.DB.prepare('UPDATE computer_links SET expires_at = ?').bind(Date.now() - 1).run();
    expect(await script({ secret })).toMatchObject({ status: 'expired' });
    expect((await web('GET', link)).status).toBe(404);
  });

  it('replaces only its own keys when connected again, and keeps its messages, name and work', async () => {
    const mini = crypto.randomUUID();
    const first = await connect(mini);
    const laptop = await connect(crypto.randomUUID(), 'notes', 'Linux laptop');
    await call(first['key-codex'], 'check_in', { agent: 'Codex' });
    await call(laptop['key-codex'], 'message_agents', { agent: 'Codex', to: 'Mac mini', text: 'Over to you.' });
    const { link, secret } = await start(mini);
    expect(await (await web('GET', link)).json()).toMatchObject({ name: 'Mac mini' });
    await web('PATCH', link, { access: 'notes', name: 'Mac mini' });
    const second = await script({ secret });
    expect(await call(first['key-codex'], 'recent')).toEqual({ status: 401 });
    expect(await call(second['key-codex'], 'check_in', { agent: 'Codex' })).toMatchObject({ messages: [{ text: 'Over to you.' }] });
    expect(await call(laptop['key-codex'], 'get_account_info')).toMatchObject({ connection: { computer: 'Linux laptop' } });
    expect((await computers()).map((one) => `${one.name} ${one.connected}`).sort()).toEqual(['Linux laptop true', 'Mac mini true']);
  });

  it('gives no more than was allowed', async () => {
    const keys = await connect(crypto.randomUUID(), 'read');
    expect(await call(keys['key-codex'], 'save_note', { text: 'x' })).toHaveProperty('error');
    expect((await computers())[0].agents.every((one) => !one.can_write)).toBe(true);
  });

  it('shows a computer that is not connected, and one with only the app', async () => {
    const keys = await connect(crypto.randomUUID());
    const device = (id: string, name: string) => testEnv.DB.prepare("INSERT INTO devices (id, user_id, name, platform, root_folder_path, last_seen_at, created_at) VALUES (?, ?, ?, 'macos', '~', ?, ?)").bind(`${id}${actor.userId}`, actor.userId, name, Date.now(), Date.now()).run();
    await device('a', 'MacMini.lan');
    await device('b', 'MacBook Pro');
    expect(await computers()).toMatchObject([
      { name: 'Mac mini', connected: true, eavesy_app: true },
      { name: 'MacBook Pro', id: null, connected: false, agents: [], eavesy_app: true },
    ]);
    // The computer takes itself off with its own key; someone else's computer stays.
    const leave = (key: string) => handler(ComputersRoute, 'DELETE')({ request: new Request(`${SITE}/api/computers`, { method: 'DELETE', headers: { authorization: `Bearer ${key}` } }), params: {} });
    expect(await (await leave(`nt_${'0'.repeat(64)}`)).json()).toEqual({ ok: false });
    expect(await (await leave(keys['key-cli'])).json()).toEqual({ ok: true });
    expect(await call(keys['key-claude-code'], 'recent')).toEqual({ status: 401 });
    expect((await computers()).find((one) => one.name === 'Mac mini')).toMatchObject({ connected: false });
    const mine = await connect(crypto.randomUUID());
    const id = (await computers()).find((one) => one.connected)?.id;
    actor.userId = await user();
    const other = await handler(ComputersRoute, 'DELETE')({ request: new Request(`${SITE}/api/computers`, { method: 'DELETE', headers: { 'content-type': 'application/json', origin: SITE }, body: JSON.stringify({ id }) }), params: {} });
    expect(await other.json()).toEqual({ ok: false });
    expect(await call(mine['key-codex'], 'recent')).not.toHaveProperty('status');
  });
});
