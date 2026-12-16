// A note write retried after a lost reply must not land twice: save_note and
// update_note take a request_id, and the same call sent again is answered from
// the first one. Synthetic users and tokens only.
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import { Route as McpTokensRoute } from '../../src/routes/api/mcp-tokens';

interface TestEnv {
  DB: D1Database;
  AUDIO_BUCKET: R2Bucket;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
}
const testEnv = env as unknown as TestEnv;
type RouteHandler = (ctx: { request: Request; params: Record<string, string> }) => Promise<Response>;
const tokensRoute = (method: string) =>
  (McpTokensRoute.options as unknown as { server: { handlers: Record<string, RouteHandler> } }).server.handlers[method];

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));

const USER = 'user_requests';
const workerEnv = () =>
  ({ DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, AI: {}, VECTORIZE: {} }) as unknown as Parameters<typeof mcpWorker.fetch>[1];

async function mint(name = 'Claude'): Promise<{ id: string; token: string }> {
  const response = await tokensRoute('POST')({
    request: new Request('https://eavesy.test/api/mcp-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, scopes: ['read', 'write'] }),
    }),
    params: {},
  });
  expect(response.status).toBe(201);
  return response.json();
}

const rpc = async (token: string, name: string, args: Record<string, unknown>) =>
  (await mcpWorker.fetch(
    new Request('https://mcp.eavesy.com/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
    workerEnv(),
  )).json<{ result?: { isError?: boolean; content?: { text: string }[] }; error?: { message: string } }>();
const call = async (token: string, name: string, args: Record<string, unknown>) => {
  const body = await rpc(token, name, args);
  if (body.error || body.result?.isError) throw new Error(body.error?.message ?? body.result?.content?.[0]?.text);
  return JSON.parse(body.result?.content?.[0]?.text ?? 'null');
};
const error = async (token: string, name: string, args: Record<string, unknown>) => {
  const body = await rpc(token, name, args);
  return body.error?.message ?? (body.result?.isError ? body.result.content?.[0]?.text : undefined);
};
const rest = (token: string, method: string, path: string, body: unknown) =>
  mcpWorker.fetch(
    new Request(`https://mcp.eavesy.com/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
    workerEnv(),
  );
const count = async (sql: string, ...values: unknown[]) =>
  (await testEnv.DB.prepare(sql).bind(...values).first<{ n: number }>())?.n ?? 0;
const notesNamed = (text: string) => count(`SELECT count(*) n FROM captures WHERE user_id = ? AND transcript = ?`, USER, text);

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  actor.userId = USER;
  const now = Date.now();
  await testEnv.DB.batch([
    testEnv.DB.prepare('DELETE FROM note_requests'),
    testEnv.DB.prepare('DELETE FROM captures WHERE user_id = ?').bind(USER),
    testEnv.DB.prepare('DELETE FROM rate_limits'),
    testEnv.DB.prepare('DELETE FROM mcp_tokens'),
    testEnv.DB.prepare('DELETE FROM users WHERE id = ?').bind(USER),
  ]);
  await testEnv.DB.prepare(
    `INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at)
     VALUES (?, 'whisper', 'en', 0, ?, ?)`,
  )
    .bind(USER, now, now)
    .run();
});

describe('note writes with a request_id', () => {
  it('a save sent twice with one request_id makes one note and answers both alike', async () => {
    const { token } = await mint();
    const first = await call(token, 'save_note', { text: '# Plan\n\n- one', request_id: 'save-0001-retry' });
    const again = await call(token, 'save_note', { text: '# Plan\n\n- one', request_id: 'save-0001-retry' });
    expect(again).toEqual({ ...first, replayed: true });
    expect(await notesNamed('# Plan\n\n- one')).toBe(1);
    // The retry spends no quota of its own.
    expect(await count(`SELECT count AS n FROM rate_limits WHERE key LIKE ?`, `%:capture:${USER}:%`)).toBe(1);
    // Without a request_id each call is a new note, as before.
    await call(token, 'save_note', { text: 'plain' });
    await call(token, 'save_note', { text: 'plain' });
    expect(await notesNamed('plain')).toBe(2);
  });

  it('an append sent twice with one request_id adds the text once, even after the note moved on', async () => {
    const { token } = await mint();
    const saved = await call(token, 'save_note', { text: 'Log' });
    const added = await call(token, 'update_note', { id: saved.id, text: 'Step one', request_id: 'append-0001-x' });
    expect(await call(token, 'update_note', { id: saved.id, text: 'Step one', request_id: 'append-0001-x' })).toEqual({ ...added, replayed: true });
    await call(token, 'update_note', { id: saved.id, text: 'Step two', request_id: 'append-0002-x' });
    // The first append retried late: still once.
    await call(token, 'update_note', { id: saved.id, text: 'Step one', request_id: 'append-0001-x' });
    expect((await call(token, 'get', { id: saved.id })).text).toBe('Log\n\nStep one\n\nStep two\n');
  });

  it('a replace retried after it landed is answered, not refused as stale', async () => {
    const { token } = await mint();
    const saved = await call(token, 'save_note', { text: 'v1' });
    const read = await call(token, 'get', { id: saved.id });
    const args = { id: saved.id, text: 'v2', mode: 'replace', if_updated_at: read.updated_at, request_id: 'replace-0001' };
    const replaced = await call(token, 'update_note', args);
    expect(await call(token, 'update_note', args)).toEqual({ ...replaced, replayed: true });
    expect((await call(token, 'get', { id: saved.id })).text).toBe('v2');
  });

  it('reusing a request_id for a different call writes nothing and says so', async () => {
    const { token } = await mint();
    const saved = await call(token, 'save_note', { text: 'Log', request_id: 'reuse-0001-id' });
    expect(await error(token, 'save_note', { text: 'Other', request_id: 'reuse-0001-id' })).toContain('already used for a different call');
    expect(await error(token, 'update_note', { id: saved.id, text: 'More', request_id: 'reuse-0001-id' })).toContain('already used for a different call');
    expect(await notesNamed('Other')).toBe(0);
    expect((await call(token, 'get', { id: saved.id })).text).toBe('Log');
  });

  it('request_ids belong to one connection: another may use the same one', async () => {
    const a = await mint('Claude');
    const b = await mint('Cursor');
    await call(a.token, 'save_note', { text: 'same', request_id: 'shared-0001' });
    const fromB = await call(b.token, 'save_note', { text: 'same', request_id: 'shared-0001' });
    expect(fromB.replayed).toBeUndefined();
    expect(await notesNamed('same')).toBe(2);
  });

  it('a call refused before writing frees its request_id for the corrected call', async () => {
    const { token } = await mint();
    const saved = await call(token, 'save_note', { text: 'Log' });
    expect(await error(token, 'update_note', { id: saved.id, text: 'x', mode: 'replace', request_id: 'refused-0001' })).toContain('replace needs if_updated_at');
    expect(await count('SELECT count(*) n FROM note_requests')).toBe(0);
    // The same id with a fixed call is a new call: the earlier one wrote nothing.
    const read = await call(token, 'get', { id: saved.id });
    await call(token, 'update_note', { id: saved.id, text: 'x', mode: 'replace', if_updated_at: read.updated_at, request_id: 'refused-0001-b' });
    expect((await call(token, 'get', { id: saved.id })).text).toBe('x');
  });

  it('a write that lands but cannot record its answer keeps its id: the retry writes nothing and says to check', async () => {
    const { token } = await mint();
    const saved = await call(token, 'save_note', { text: 'Log' });
    // The write lands, then storing its answer fails, as a dropped D1 connection would.
    await testEnv.DB.prepare(`CREATE TRIGGER answer_lost BEFORE UPDATE ON note_requests BEGIN SELECT RAISE(ABORT, 'connection lost'); END`).run();
    try {
      expect(await error(token, 'save_note', { text: 'Once', request_id: 'lost-save-0001' })).toBeTruthy();
      expect(await error(token, 'update_note', { id: saved.id, text: 'More', request_id: 'lost-append-0001' })).toBeTruthy();
    } finally {
      await testEnv.DB.prepare('DROP TRIGGER answer_lost').run();
    }
    expect(await notesNamed('Once')).toBe(1);
    expect((await call(token, 'get', { id: saved.id })).text).toBe('Log\n\nMore\n');

    // Retried at once: not answered yet, so nothing is written and the caller is told it may have landed.
    expect(await error(token, 'save_note', { text: 'Once', request_id: 'lost-save-0001' })).toContain('has not reported yet');
    expect(await error(token, 'update_note', { id: saved.id, text: 'More', request_id: 'lost-append-0001' })).toContain('may still land');
    // Retried later: still nothing written, and told to check before writing again.
    await testEnv.DB.prepare('UPDATE note_requests SET created_at = ?').bind(Date.now() - 10 * 60 * 1000).run();
    expect(await error(token, 'save_note', { text: 'Once', request_id: 'lost-save-0001' })).toContain('look for the note with recent');
    expect(await error(token, 'update_note', { id: saved.id, text: 'More', request_id: 'lost-append-0001' })).toContain('read the note with get');
    expect(await notesNamed('Once')).toBe(1);
    expect((await call(token, 'get', { id: saved.id })).text).toBe('Log\n\nMore\n');
  });

  it('answers older than a week are forgotten, and malformed ids are refused', async () => {
    const { id: connectionId, token } = await mint();
    await testEnv.DB.prepare(
      `INSERT INTO note_requests (user_id, connection_id, request_id, tool, args_hash, result, created_at) VALUES (?, ?, 'old-request-1', 'save_note', 'x', '{}', ?)`,
    )
      .bind(USER, connectionId, Date.now() - 8 * 24 * 60 * 60 * 1000)
      .run();
    await call(token, 'save_note', { text: 'new', request_id: 'new-request-1' });
    expect(await count(`SELECT count(*) n FROM note_requests WHERE request_id = 'old-request-1'`)).toBe(0);
    for (const bad of ['short', 'has space in it', 'x'.repeat(129), 42]) {
      expect(await error(token, 'save_note', { text: 'bad id', request_id: bad })).toContain('request_id must be');
    }
    expect(await notesNamed('bad id')).toBe(0);
  });

  it('the REST API takes request_id on POST /notes and PATCH /notes/{id}', async () => {
    const { token } = await mint();
    const post = () => rest(token, 'POST', '/notes', { text: 'from REST', request_id: 'rest-0001-post' });
    const first = await post();
    expect(first.status).toBe(201);
    const second = await post();
    expect(second.status).toBe(201);
    const saved = (await first.json()) as { id: string };
    expect(await second.json()).toMatchObject({ id: saved.id, replayed: true });
    expect(await notesNamed('from REST')).toBe(1);
    const patch = () => rest(token, 'PATCH', `/notes/${saved.id}`, { text: 'added', request_id: 'rest-0001-patch' });
    expect((await patch()).status).toBe(200);
    expect(await (await patch()).json()).toMatchObject({ replayed: true });
    expect((await call(token, 'get', { id: saved.id })).text).toBe('from REST\n\nadded\n');
    const clash = await rest(token, 'POST', '/notes', { text: 'different', request_id: 'rest-0001-post' });
    expect(clash.status).toBe(409);
  });
});
