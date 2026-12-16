/**
 * Who owns an agent's note across OAuth refresh and re-authorization. Drives the real /register,
 * consent route, /token and MCP handlers in miniflare with a synthetic client and user.
 */
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler, insertUser, row, testEnv } from './support';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import { Route as AuthorizeRoute } from '../../src/routes/api/oauth/authorize';
import { pkceChallenge } from '../../src/server/mcp-oauth';

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));

const MCP = 'https://mcp.eavesy.com';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'a'.repeat(20) + '-._~' + 'b'.repeat(30);
const env = () => ({ DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, AI: {}, VECTORIZE: {} }) as unknown as Parameters<typeof mcpWorker.fetch>[1];
const mcp = (path: string, init?: RequestInit) => mcpWorker.fetch(new Request(`${MCP}${path}`, init), env());

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

let seq = 0;
beforeEach(async () => {
  actor.userId = `user_rvo_${Date.now()}_${++seq}`;
  await insertUser(actor.userId);
});

async function client(name = 'Claude'): Promise<string> {
  const res = await mcp('/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': `198.51.100.${(seq % 250) + 1}` },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function authorize(clientId: string): Promise<{ access_token: string; refresh_token: string }> {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: await pkceChallenge(VERIFIER),
    code_challenge_method: 'S256',
    state: 's',
    scope: 'read write',
  });
  const consent = await handler(AuthorizeRoute, 'POST')({
    request: new Request('https://eavesy.com/api/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://eavesy.com' },
      body: JSON.stringify({ params: Object.fromEntries(params), decision: 'approve', scopes: ['read', 'write'] }),
    }),
    params: {},
  });
  const code = new URL(((await consent.json()) as { redirectTo: string }).redirectTo).searchParams.get('code')!;
  return await token({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: clientId, redirect_uri: REDIRECT });
}

async function token(form: Record<string, string>) {
  const res = await mcp('/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string };
}

async function rpc(accessToken: string, name: string, args: Record<string, unknown>) {
  const body = await (
    await mcp('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
  ).json<{ result?: { isError?: boolean; content?: { text: string }[] }; error?: { message: string } }>();
  const text = body.result?.content?.[0]?.text ?? body.error?.message;
  return body.result && !body.result.isError ? { ok: true as const, value: JSON.parse(text!) } : { ok: false as const, error: text };
}

describe('OAuth reconnect and note ownership', () => {
  it('a refreshed token is the same connection: it keeps changing the notes it saved', async () => {
    const id = await client();
    const first = await authorize(id);
    const saved = await rpc(first.access_token, 'save_note', { text: 'Before refresh' });
    expect(saved.ok).toBe(true);
    const refreshed = await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: id });
    const r = await rpc(refreshed.access_token, 'update_note', { id: saved.ok && saved.value.id, text: 'after refresh' });
    expect(r.ok).toBe(true);
  });

  it('re-authorizing the same client (the normal "Reconnect" path) keeps ownership of its notes', async () => {
    const id = await client();
    const first = await authorize(id);
    const saved = await rpc(first.access_token, 'save_note', { text: 'Before reconnect' });
    const noteId = saved.ok ? saved.value.id : '';
    const second = await authorize(id);

    const before = await row<{ saved_by_connection_id: string }>('SELECT saved_by_connection_id FROM captures WHERE id = ?', noteId);
    const tokens = (await testEnv.DB.prepare('SELECT id, revoked_at FROM mcp_tokens WHERE user_id = ? ORDER BY created_at').bind(actor.userId).all<{ id: string; revoked_at: number | null }>()).results;
    // The earlier connection is revoked, and the note moved to the one that replaced it.
    expect(tokens).toHaveLength(2);
    expect(tokens[0].revoked_at).not.toBeNull();
    expect(before?.saved_by_connection_id).toBe(tokens[1].id);

    const read = await rpc(second.access_token, 'get', { id: noteId });
    expect(read.ok && read.value.saved_by_this_connection).toBe(true);
    const r = await rpc(second.access_token, 'update_note', { id: noteId, text: 'after reconnect' });
    expect(r).toMatchObject({ ok: true });
  });

  it('a different OAuth client with the same display name never gains the first client’s notes, even after it reconnects', async () => {
    const a = await authorize(await client('Claude'));
    const bClient = await client('Claude');
    const b = await authorize(bClient);
    const saved = await rpc(a.access_token, 'save_note', { text: 'A only' });
    const r = await rpc(b.access_token, 'update_note', { id: saved.ok && saved.value.id, text: 'B' });
    expect(r.ok).toBe(false);
    const bAgain = await authorize(bClient);
    expect((await rpc(bAgain.access_token, 'update_note', { id: saved.ok && saved.value.id, text: 'B' })).ok).toBe(false);
    expect((await rpc(a.access_token, 'update_note', { id: saved.ok && saved.value.id, text: 'still A' })).ok).toBe(true);
  });
});
