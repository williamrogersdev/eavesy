/**
 * Notes written from many places at once: Macs (old builds and new), the web editor, agents over
 * MCP and REST. What each may overwrite, what a retry does, who may change whose note, and how
 * notes are labelled and filed. Synthetic users in miniflare (local D1 + R2).
 */
import { applyD1Migrations } from 'cloudflare:test';
import type { R2Bucket } from '@cloudflare/workers-types';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { handler, insertDeviceActor, insertUser, requestBody, row, sha256, testEnv } from './support';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import { Route as CapturesRoute } from '../../src/routes/api/captures';
import { Route as CaptureRoute } from '../../src/routes/api/captures/$id';
import { Route as DeviceCapturesRoute } from '../../src/routes/api/devices/captures/index';
import { Route as McpTokensRoute } from '../../src/routes/api/mcp-tokens';

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

let seq = 0;
/** A fresh synthetic user per test, so tests never share rows. */
async function freshUser(opts: { mac?: boolean } = {}): Promise<{ userId: string; mac: string | null }> {
  const userId = `user_rv_${Date.now()}_${++seq}`;
  const mac = opts.mac ? await insertDeviceActor(userId, `dev_${userId}`) : (await insertUser(userId), null);
  actor.userId = userId;
  return { userId, mac };
}

const web = (route: { options: unknown }, method: string, url: string, init: RequestInit = {}, params: Record<string, string> = {}) =>
  handler(route, method)({ request: new Request(`https://eavesy.test${url}`, { method, ...init }), params });
const json = (body: unknown): RequestInit => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function mint(name = 'Claude', scopes: string[] = ['write']): Promise<{ id: string; token: string }> {
  const response = await web(McpTokensRoute, 'POST', '/api/mcp-tokens', json({ name, scopes }));
  expect(response.status).toBe(201);
  return response.json();
}

const mcpEnv = (bucket: unknown = testEnv.AUDIO_BUCKET) =>
  ({ DB: testEnv.DB, AUDIO_BUCKET: bucket, AI: {}, VECTORIZE: {} }) as unknown as Parameters<typeof mcpWorker.fetch>[1];

type RpcBody = { result?: { isError?: boolean; content?: { text: string }[] }; error?: { code: number; message: string } };
// A tool's reply is whatever JSON that tool returns; each test reads the fields it checks.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function rpc(token: string, name: string, args: Record<string, unknown>, bucket?: unknown): Promise<{ ok: boolean; value: any; error?: string }> {
  const body = await (
    await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      mcpEnv(bucket),
    )
  ).json<RpcBody>();
  const text = body.result?.content?.[0]?.text;
  if (body.error) return { ok: false, value: null, error: body.error.message };
  if (body.result?.isError) return { ok: false, value: null, error: text };
  return { ok: true, value: JSON.parse(text ?? 'null') };
}
async function tool(token: string, name: string, args: Record<string, unknown>) {
  const r = await rpc(token, name, args);
  if (!r.ok) throw new Error(`${name} failed: ${r.error}`);
  return r.value;
}

const rest = (token: string, method: string, path: string, body?: unknown) =>
  mcpWorker.fetch(
    new Request(`https://mcp.eavesy.com/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    mcpEnv(),
  );

/** What the Mac sends (desktop/src-tauri/src/capture_sync.rs `upload_one` / `put_note`). */
function macSend(mac: string, method: 'POST' | 'PUT', clientId: string, text: string, extra: Record<string, string> = {}) {
  const body = new TextEncoder().encode(text);
  return web(DeviceCapturesRoute, method, '/api/devices/captures', {
    headers: {
      authorization: `Bearer ${mac}`,
      'content-type': 'text/markdown',
      'content-length': String(body.byteLength),
      'x-client-capture-id': clientId,
      // The Mac sends x-title only on the first upload; put_note sends none.
      ...(method === 'POST' ? { 'x-title': 'Note' } : {}),
      ...extra,
    },
    body: requestBody(body),
  });
}
async function macNote(mac: string, text: string): Promise<{ id: string; clientId: string }> {
  const clientId = crypto.randomUUID();
  const made = await macSend(mac, 'POST', clientId, text);
  expect(made.status).toBe(201);
  return { id: ((await made.json()) as { id: string }).id, clientId };
}
async function macChanges(mac: string) {
  const res = await web(DeviceCapturesRoute, 'GET', '/api/devices/captures?changedSince=0&limit=200', { headers: { authorization: `Bearer ${mac}` } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { items: { id: string; clientCaptureId?: string | null; updatedAt?: number }[] }).items;
}

async function webNote(text: string): Promise<string> {
  const made = await web(CapturesRoute, 'POST', '/api/captures', json({ text }));
  expect(made.status).toBe(201);
  return ((await made.json()) as { id: string }).id;
}
const webPatch = (id: string, body: Record<string, unknown>) => web(CaptureRoute, 'PATCH', `/api/captures/${id}`, json(body), { id });

async function note(id: string) {
  return (await row<{ transcript: string; updated_at: number; title: string; r2_key: string; source: string; app_name: string | null; saved_by_connection_id: string | null; folder_id: string | null }>(
    'SELECT transcript, updated_at, title, r2_key, source, app_name, saved_by_connection_id, folder_id FROM captures WHERE id = ?',
    id,
  ))!;
}
async function objectsFor(userId: string) {
  return (await testEnv.AUDIO_BUCKET.list({ prefix: `users/${userId}/captures/` })).objects.map((o) => o.key);
}
async function quotaUsed(userId: string): Promise<number> {
  const r = await row<{ n: number }>(`SELECT coalesce(sum(count), 0) AS n FROM rate_limits WHERE key LIKE ?`, `budget:user:%:${userId}:%`);
  return Number(r?.n ?? 0);
}
async function folder(userId: string, id: string, name: string, match: string[] = []) {
  await testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, about, vocabulary_json, match_json) VALUES (?, ?, ?, '', '[]', ?)`)
    .bind(id, userId, name, JSON.stringify(match))
    .run();
}

// ---------------------------------------------------------------------------------------------
// 1. Mac edits of server-born notes
// ---------------------------------------------------------------------------------------------

describe('Mac edits of notes the server created (web composer, MCP save_note, REST/CLI)', () => {
  const sources = ['web composer', 'MCP save_note', 'REST POST /v1/notes'] as const;
  async function serverBorn(source: (typeof sources)[number]): Promise<string> {
    if (source === 'web composer') return await webNote('Server-born\n\nfirst');
    const { token } = await mint();
    if (source === 'MCP save_note') return (await tool(token, 'save_note', { text: 'Server-born\n\nfirst' })).id;
    const res = await rest(token, 'POST', '/notes', { text: 'Server-born\n\nfirst' });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  it.each(sources)('premise: a note made by %s reaches the Mac change feed with no client capture id', async (source) => {
    const { mac } = await freshUser({ mac: true });
    const id = await serverBorn(source);
    const item = (await macChanges(mac!)).find((i) => i.id === id);
    expect(item).toBeDefined();
    // So the Mac keys it by its cloud id (capture_sync.rs local_id) and sends that id back on an edit.
    expect(item?.clientCaptureId ?? null).toBeNull();
  });

  it.each(sources)('a Mac edit of a note made by %s, sent with the text it started from, is taken', async (source) => {
    const { mac } = await freshUser({ mac: true });
    const id = await serverBorn(source);
    const base = await sha256((await note(id)).transcript);
    const res = await macSend(mac!, 'PUT', id, 'Server-born\n\nedited on the Mac', { 'x-base-sha256': base });
    expect({ status: res.status, text: (await note(id)).transcript }).toEqual({ status: 200, text: 'Server-born\n\nedited on the Mac' });
  });

  it.each(sources)('a Mac edit of a note made by %s with no base (Macs built before it was sent) is refused and changes nothing', async (source) => {
    const { mac } = await freshUser({ mac: true });
    const id = await serverBorn(source);
    const before = (await note(id)).transcript;
    const res = await macSend(mac!, 'PUT', id, 'Server-born\n\nedited on an old Mac');
    expect(res.status).toBe(400);
    expect((await note(id)).transcript).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------
// 2. Stale Mac edits overwrite newer server edits
// ---------------------------------------------------------------------------------------------

describe('a Mac edit made from older text', () => {
  it('with x-base-sha256: an agent append and a web edit both survive a stale Mac edit, and the Mac can then merge and resend', async () => {
    const { mac } = await freshUser({ mac: true });
    const { token } = await mint();
    const saved = await tool(token, 'save_note', { text: 'Plan' });
    const downloaded = (await note(saved.id)).transcript; // what the Mac pulled
    await tool(token, 'update_note', { id: saved.id, text: 'agent line' });
    const { updated_at } = await note(saved.id);
    expect((await webPatch(saved.id, { text: `${(await note(saved.id)).transcript}\nweb line\n`, ifUpdatedAt: updated_at })).status).toBe(200);
    const stale = await macSend(mac!, 'PUT', saved.id, `${downloaded}\n\nmac line`, { 'x-base-sha256': await sha256(downloaded) });
    expect(stale.status).toBe(409);
    const conflict = (await stale.json()) as { text: string; sha256: string };
    expect(conflict.text).toContain('agent line');
    expect(conflict.text).toContain('web line');
    const merged = `${conflict.text.trimEnd()}\n\nmac line\n`;
    const resent = await macSend(mac!, 'PUT', saved.id, merged, { 'x-base-sha256': conflict.sha256 });
    expect(resent.status).toBe(200);
    const final = (await note(saved.id)).transcript;
    for (const part of ['agent line', 'web line', 'mac line']) expect(final).toContain(part);
    // The agent still owns its note after the Mac's edit.
    expect((await rpc(token, 'update_note', { id: saved.id, text: 'agent again' })).ok).toBe(true);
  });

  it('a Mac cannot reach another user’s note, or a non-note capture, by its cloud id', async () => {
    await freshUser();
    const { token } = await mint();
    const theirs = (await tool(token, 'save_note', { text: 'Private' })).id;
    const { mac } = await freshUser({ mac: true });
    expect((await macSend(mac!, 'PUT', theirs, 'x', { 'x-base-sha256': await sha256('Private') })).status).toBe(404);
    expect((await note(theirs)).transcript).toBe('Private');
  });

  it('a Mac edit with no base to a note the Mac made itself still wins, as it did before bases were sent (Macs not yet updated)', async () => {
    // Kept for Macs that send no base: refusing them would strand their edits. A later release can refuse these.
    const { mac } = await freshUser({ mac: true });
    const { id, clientId } = await macNote(mac!, 'Log\n\nfirst');
    const before = await note(id);
    expect((await webPatch(id, { text: 'Log\n\nfirst\n\nadded on the web', ifUpdatedAt: before.updated_at })).status).toBe(200);
    const stale = await macSend(mac!, 'PUT', clientId, 'Log\n\nfirst, edited on the Mac');
    expect(stale.status).toBe(200);
    expect((await note(id)).transcript).toBe('Log\n\nfirst, edited on the Mac');
  });

  it('a Mac edit that does send x-if-updated-at from before a newer edit is refused 409, and nothing changes', async () => {
    const { mac } = await freshUser({ mac: true });
    const { id, clientId } = await macNote(mac!, 'Log\n\nfirst');
    const before = await note(id);
    expect((await webPatch(id, { text: 'Log\n\nweb', ifUpdatedAt: before.updated_at })).status).toBe(200);
    const res = await macSend(mac!, 'PUT', clientId, 'Log\n\nmac', { 'x-if-updated-at': String(before.updated_at) });
    expect(res.status).toBe(409);
    expect((await note(id)).transcript).toBe('Log\n\nweb');
    expect((await objectsFor((await row<{ user_id: string }>('SELECT user_id FROM captures WHERE id = ?', id))!.user_id)).length, 'the text, and the one the web edit replaced').toBe(2);
  });

  it('a stale Mac edit never erases an update_note append, with or without a base', async () => {
    const { mac } = await freshUser({ mac: true });
    const { token } = await mint();
    const saved = await tool(token, 'save_note', { text: 'Plan\n\nstep one' });
    await tool(token, 'update_note', { id: saved.id, text: 'step two (agent)' });
    // A Mac that pulled "step one" before the append edits from that text: an old build sends no base, a new one does.
    expect((await macSend(mac!, 'PUT', saved.id, 'Plan\n\nstep one, edited on an old Mac')).status).toBe(400);
    const res = await macSend(mac!, 'PUT', saved.id, 'Plan\n\nstep one, edited on the Mac', { 'x-base-sha256': await sha256('Plan\n\nstep one') });
    expect(res.status).toBe(409);
    expect((await note(saved.id)).transcript).toContain('step two (agent)');
  });
});

// ---------------------------------------------------------------------------------------------
// 3. Cross-client races on one note (server side)
// ---------------------------------------------------------------------------------------------

describe('cross-client races', () => {
  it('concurrent update_note appends: every append reported as done is in the text exactly once; the rest are retryable 409s; no orphan objects', async () => {
    const { userId } = await freshUser();
    const { token } = await mint();
    const saved = await tool(token, 'save_note', { text: 'Race log' });
    const done: string[] = [];
    for (let round = 0; round < 6; round++) {
      const parts = [0, 1, 2].map((i) => `round ${round} writer ${i}`);
      const results = await Promise.all(parts.map((text) => rpc(token, 'update_note', { id: saved.id, text })));
      results.forEach((r, i) => {
        if (r.ok) done.push(parts[i]);
        else expect(r.error).toMatch(/changed while it was being updated|Read it again/);
      });
    }
    const text = (await note(saved.id)).transcript;
    for (const part of done) expect(text.split(part).length - 1).toBe(1);
    expect(done.length).toBeGreaterThan(0);
    expect(await objectsFor(userId)).toHaveLength(1);
  });

  it('an agent append racing a web edit: whatever each side was told succeeded is in the final text', async () => {
    for (let round = 0; round < 6; round++) {
      await freshUser();
      const { token } = await mint();
      const saved = await tool(token, 'save_note', { text: 'Shared\n\nbase' });
      const read = await note(saved.id);
      const webText = `Shared\n\nbase, rewritten on the web ${round}`;
      const appendText = `agent line ${round}`;
      const [w, a] = await Promise.all([webPatch(saved.id, { text: webText, ifUpdatedAt: read.updated_at }), rpc(token, 'update_note', { id: saved.id, text: appendText })]);
      const final = (await note(saved.id)).transcript;
      if (a.ok) expect(final).toContain(appendText);
      if (w.status === 200) expect(final).toContain(webText.trimEnd());
      expect([200, 409]).toContain(w.status);
      expect(a.ok || /changed/.test(a.error ?? '')).toBe(true);
    }
  });

  it('two web editors that opened the same version: exactly one save lands, the other gets 409', async () => {
    await freshUser();
    const id = await webNote('Draft');
    const { updated_at } = await note(id);
    const [a, b] = await Promise.all([webPatch(id, { text: 'Draft A', ifUpdatedAt: updated_at }), webPatch(id, { text: 'Draft B', ifUpdatedAt: updated_at })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(['Draft A', 'Draft B']).toContain((await note(id)).transcript);
  });

  it('update_note replace with if_updated_at from before a web edit is refused, and the web text stays', async () => {
    await freshUser();
    const { token } = await mint();
    const saved = await tool(token, 'save_note', { text: 'Spec' });
    const read = await tool(token, 'get', { id: saved.id });
    const { updated_at } = await note(saved.id);
    expect((await webPatch(saved.id, { text: 'Spec, edited by hand', ifUpdatedAt: updated_at })).status).toBe(200);
    const r = await rpc(token, 'update_note', { id: saved.id, text: 'Spec v2', mode: 'replace', if_updated_at: read.updated_at });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/after you read it/);
    expect((await note(saved.id)).transcript).toBe('Spec, edited by hand');
  });

  it('a web edit opened before an agent append is refused 409, title included', async () => {
    await freshUser();
    const { token } = await mint();
    const saved = await tool(token, 'save_note', { text: 'Notes' });
    const opened = (await note(saved.id)).updated_at;
    await tool(token, 'update_note', { id: saved.id, text: 'agent addition' });
    const res = await webPatch(saved.id, { text: 'Notes, edited', title: 'Chosen title', ifUpdatedAt: opened });
    expect(res.status).toBe(409);
    const after = await note(saved.id);
    expect(after.transcript).toContain('agent addition');
    expect(after.title).toBe('Notes');
  });

  it('a title-only or project-only PATCH carries no conflict check (last writer wins on the title)', async () => {
    await freshUser();
    const id = await webNote('Untitled thought');
    const { updated_at } = await note(id);
    expect((await webPatch(id, { title: 'First rename' })).status).toBe(200);
    // ifUpdatedAt is ignored without text.
    expect((await webPatch(id, { title: 'Second rename', ifUpdatedAt: updated_at })).status).toBe(200);
    expect((await note(id)).title).toBe('Second rename');
  });

  it('filing a note under a project moves its change time, so an agent replace from before it is refused (conservative)', async () => {
    const { userId } = await freshUser();
    await folder(userId, `p_${userId}`, 'Filing');
    const { token } = await mint();
    const saved = await tool(token, 'save_note', { text: 'File me' });
    const read = await tool(token, 'get', { id: saved.id });
    await new Promise((r) => setTimeout(r, 5));
    expect((await webPatch(saved.id, { folderId: `p_${userId}` })).status).toBe(200);
    const r = await rpc(token, 'update_note', { id: saved.id, text: 'replaced', mode: 'replace', if_updated_at: read.updated_at });
    expect(r.ok).toBe(false);
    expect((await note(saved.id)).transcript).toBe('File me');
  });
});

// ---------------------------------------------------------------------------------------------
// 4. Failed and retried writes
// ---------------------------------------------------------------------------------------------

describe('failed and retried writes', () => {
  it('a refused update_note (stale replace) spends no capture quota', async () => {
    const { userId } = await freshUser();
    const { token } = await mint();
    const saved = await tool(token, 'save_note', { text: 'Quota' });
    const used = await quotaUsed(userId);
    expect(used).toBeGreaterThan(0); // the counter is really being read
    const r = await rpc(token, 'update_note', { id: saved.id, text: 'x', mode: 'replace', if_updated_at: '2020-01-01T00:00:00.000Z' });
    expect(r.ok).toBe(false);
    expect(await quotaUsed(userId)).toBe(used);
  });

  it('update_note with R2 failing on put leaves the note, the objects and the quota as they were', async () => {
    const { userId } = await freshUser();
    const { token } = await mint();
    const saved = await tool(token, 'save_note', { text: 'Durable' });
    const used = await quotaUsed(userId);
    const bucket = testEnv.AUDIO_BUCKET as R2Bucket;
    const failing = {
      get: (...a: Parameters<R2Bucket['get']>) => bucket.get(...a),
      head: (...a: Parameters<R2Bucket['head']>) => bucket.head(...a),
      delete: (...a: Parameters<R2Bucket['delete']>) => bucket.delete(...a),
      list: (...a: Parameters<R2Bucket['list']>) => bucket.list(...a),
      put: async () => {
        throw new Error('synthetic R2 outage');
      },
    };
    const r = await rpc(token, 'update_note', { id: saved.id, text: 'never stored' }, failing);
    expect(r.ok).toBe(false);
    expect((await note(saved.id)).transcript).toBe('Durable');
    expect(await objectsFor(userId)).toHaveLength(1);
    expect(await quotaUsed(userId)).toBe(used);
  });

  it('an update_note append retried after a lost reply is appended twice (no idempotency key)', async () => {
    await freshUser();
    const { token } = await mint();
    const saved = await tool(token, 'save_note', { text: 'Retry log' });
    await tool(token, 'update_note', { id: saved.id, text: 'once' });
    await tool(token, 'update_note', { id: saved.id, text: 'once' }); // the client never saw the first reply
    expect((await note(saved.id)).transcript.split('once').length - 1).toBe(2);
  });

  it('a save_note retried after a lost reply makes a second note', async () => {
    const { userId } = await freshUser();
    const { token } = await mint();
    await tool(token, 'save_note', { text: 'Same note' });
    await tool(token, 'save_note', { text: 'Same note' });
    expect((await row<{ n: number }>(`SELECT count(*) AS n FROM captures WHERE user_id = ? AND kind = 'note'`, userId))!.n).toBe(2);
  });

  it('the Mac resending an edit whose reply was lost is a no-op and is not charged', async () => {
    const { userId, mac } = await freshUser({ mac: true });
    const { clientId } = await macNote(mac!, 'Mac note');
    expect((await macSend(mac!, 'PUT', clientId, 'Mac note v2')).status).toBe(200);
    const used = await quotaUsed(userId);
    const again = await macSend(mac!, 'PUT', clientId, 'Mac note v2');
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ unchanged: true });
    expect(await quotaUsed(userId)).toBe(used);
  });

  it('the web editor retrying a save whose reply was lost succeeds instead of reporting its own edit as a conflict', async () => {
    await freshUser();
    const id = await webNote('Web note');
    const { updated_at } = await note(id);
    expect((await webPatch(id, { text: 'Web note, saved', ifUpdatedAt: updated_at })).status).toBe(200);
    // Same request again: the text on the server is already exactly this.
    const retry = await webPatch(id, { text: 'Web note, saved', ifUpdatedAt: updated_at });
    expect(retry.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------
// 5. Ownership, permissions and REST read-back
// ---------------------------------------------------------------------------------------------

describe('ownership and permissions', () => {
  it('two connections with the same name: both can add to an agent’s note, and each is told which notes are its own', async () => {
    await freshUser();
    const a = await mint('Claude');
    const b = await mint('Claude');
    const saved = await tool(a.token, 'save_note', { text: 'Owned by A' });
    expect((await tool(a.token, 'get', { id: saved.id })).saved_by_this_connection).toBe(true);
    expect((await tool(b.token, 'get', { id: saved.id })).saved_by_this_connection).toBe(false);
    const listed = (await tool(b.token, 'recent', { kinds: ['note'] })).items.find((i: { id: string }) => i.id === saved.id);
    expect(listed).toMatchObject({ saved_by: 'Claude', saved_by_this_connection: false });
    expect(await tool(b.token, 'update_note', { id: saved.id, text: 'B adds' })).toMatchObject({ saved_by_this_connection: false });
    expect((await note(saved.id)).transcript).toBe('Owned by A\n\nB adds\n');
  });

  it('another user’s note id answers exactly like an id that does not exist', async () => {
    await freshUser();
    const { token: theirs } = await mint();
    const saved = await tool(theirs, 'save_note', { text: 'Private' });
    await freshUser();
    const { token: mine } = await mint();
    const foreign = await rpc(mine, 'update_note', { id: saved.id, text: 'x' });
    const missing = await rpc(mine, 'update_note', { id: 'cap_does_not_exist', text: 'x' });
    expect(foreign.ok).toBe(false);
    expect(foreign.error?.replace(saved.id, 'ID')).toBe(missing.error?.replace('cap_does_not_exist', 'ID'));
    expect((await note(saved.id)).transcript).toBe('Private');
  });

  it('a read-only connection cannot save or update notes; a revoked one cannot do anything', async () => {
    await freshUser();
    const writer = await mint('Writer', ['write']);
    const reader = await mint('Reader', ['read']);
    const saved = await tool(writer.token, 'save_note', { text: 'Scoped' });
    expect((await rpc(reader.token, 'update_note', { id: saved.id, text: 'x' })).ok).toBe(false);
    expect((await rpc(reader.token, 'save_note', { text: 'x' })).ok).toBe(false);
    await testEnv.DB.prepare('UPDATE mcp_tokens SET revoked_at = ? WHERE id = ?').bind(Date.now(), writer.id).run();
    const revoked = await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${writer.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_note', arguments: { id: saved.id, text: 'x' } } }),
      }),
      mcpEnv(),
    );
    expect(revoked.status).toBe(401);
    expect((await note(saved.id)).transcript).toBe('Scoped');
  });

  it('an agent cannot change a note the user wrote on the web or on a Mac', async () => {
    const { mac } = await freshUser({ mac: true });
    const { token } = await mint();
    const webId = await webNote('Typed by hand');
    const { id: macId } = await macNote(mac!, 'Typed on the Mac');
    for (const id of [webId, macId]) {
      const r = await rpc(token, 'update_note', { id, text: 'agent' });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/The user wrote that note/);
    }
    expect((await note(webId)).transcript).toBe('Typed by hand');
  });

  it('the user editing an agent note by hand keeps the agent’s ownership and its “Saved by”', async () => {
    await freshUser();
    const { token } = await mint('Claude Code');
    const saved = await tool(token, 'save_note', { text: 'Agent plan' });
    const { updated_at } = await note(saved.id);
    expect((await webPatch(saved.id, { text: 'Agent plan, tweaked by hand', ifUpdatedAt: updated_at })).status).toBe(200);
    const after = await note(saved.id);
    expect({ app: after.app_name, source: after.source }).toEqual({ app: 'Claude Code', source: 'web' });
    expect((await rpc(token, 'update_note', { id: saved.id, text: 'agent again' })).ok).toBe(true);
  });

  it('renaming the connection keeps ownership; "Saved by" keeps the name it had when saved', async () => {
    await freshUser();
    const conn = await mint('Old name');
    const saved = await tool(conn.token, 'save_note', { text: 'Named' });
    await testEnv.DB.prepare('UPDATE mcp_tokens SET name = ? WHERE id = ?').bind('New name', conn.id).run();
    const updated = await tool(conn.token, 'update_note', { id: saved.id, text: 'more' });
    expect(updated).toMatchObject({ saved_by: 'Old name', saved_by_this_connection: true });
  });

  it('REST: PATCH /v1/notes/{id} statuses and read-back through GET /v1/items/{id}', async () => {
    await freshUser();
    const key = await mint('CLI key');
    const other = await mint('Other key');
    const ro = await mint('RO key', ['read']);
    const created = await rest(key.token, 'POST', '/notes', { text: 'REST note' });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const appended = await rest(key.token, 'PATCH', `/notes/${id}`, { text: 'appended over REST' });
    expect(appended.status).toBe(200);
    const body = (await appended.json()) as { updated_at: string };
    const read = (await (await rest(key.token, 'GET', `/items/${id}`)).json()) as { text: string; updated_at: string; saved_by_this_connection: boolean };
    expect(read).toMatchObject({ text: 'REST note\n\nappended over REST\n', updated_at: body.updated_at, saved_by_this_connection: true });

    expect((await rest(other.token, 'PATCH', `/notes/${id}`, { text: 'x' })).status).toBe(200);
    expect((await rest(ro.token, 'PATCH', `/notes/${id}`, { text: 'x' })).status).toBe(403);
    expect((await rest(key.token, 'PATCH', `/notes/${id}`, { text: 'x', mode: 'replace', if_updated_at: '2020-01-01T00:00:00.000Z' })).status).toBe(409);
    expect((await rest(key.token, 'PATCH', `/notes/${id}`, {})).status).toBe(400);
    expect((await rest(key.token, 'PATCH', '/notes/cap_nope', { text: 'x' })).status).toBe(404);
    expect((await note(id)).transcript).toBe('REST note\n\nappended over REST\n\nx\n');
  });

  it('REST POST /v1/notes with "context": null is refused (400) rather than treated as absent', async () => {
    await freshUser();
    const key = await mint();
    const res = await rest(key.token, 'POST', '/notes', { text: 'null context', context: null });
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------------
// 6. Historic attribution
// ---------------------------------------------------------------------------------------------

describe('historic attribution', () => {
  async function legacyAgentNote(userId: string, id: string) {
    // Exactly what save_note wrote before this branch (9e02be10): source 'web', no app name, no connection id.
    const now = Date.now();
    await testEnv.DB.prepare(
      `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, transcript, transcript_status, created_at, updated_at)
       VALUES (?, ?, 'note', 'note', 'web', 'Old agent plan', ?, 'text/markdown', 3, 'old', 'complete', ?, ?)`,
    )
      .bind(id, userId, `users/${userId}/captures/${id}.md`, now, now)
      .run();
  }

  it('a web note saved before authors were recorded reads as author-not-recorded in MCP get and on its page; a composer note is the user’s', async () => {
    const { userId } = await freshUser();
    const legacy = `cap_legacy_${userId}`;
    await legacyAgentNote(userId, legacy);
    const typed = await webNote('Typed in the composer');
    const { token } = await mint();
    expect((await tool(token, 'get', { id: legacy })).author_recorded).toBe(false);
    expect((await tool(token, 'get', { id: typed })).author_recorded).toBeUndefined();
    const detail = (await (await web(CaptureRoute, 'GET', `/api/captures/${legacy}`, {}, { id: legacy })).json()) as { authorRecorded?: boolean };
    expect(detail.authorRecorded).toBe(false);
  });

  it('in lists (MCP recent, REST /items) a note saved before authors were recorded is also marked author-not-recorded, not shown as the user’s own', async () => {
    const { userId } = await freshUser();
    const legacy = `cap_legacy4_${userId}`;
    await legacyAgentNote(userId, legacy);
    const { token } = await mint();
    const recent = (await tool(token, 'recent', { kinds: ['note'] })).items as { id: string; author_recorded?: boolean }[];
    const listed = (await (await rest(token, 'GET', '/items?kinds=note')).json()) as { items: { id: string; author_recorded?: boolean }[] };
    expect(recent.some((i) => i.id === legacy) && listed.items.some((i) => i.id === legacy)).toBe(true);
    expect({
      recent: recent.find((i) => i.id === legacy)?.author_recorded,
      rest: listed.items.find((i) => i.id === legacy)?.author_recorded,
    }).toEqual({ recent: false, rest: false });
  });

  it('the web library list also says a note saved before authors were recorded’s author is unknown', async () => {
    const { userId } = await freshUser();
    await legacyAgentNote(userId, `cap_legacy3_${userId}`);
    const list = (await (await web(CapturesRoute, 'GET', '/api/captures')).json()) as { items: { id: string; authorRecorded?: boolean }[] };
    expect(list.items.find((i) => i.id === `cap_legacy3_${userId}`)?.authorRecorded).toBe(false);
  });

  it('update_note on a note saved before authors were recorded explains that its author was not recorded', async () => {
    const { userId } = await freshUser();
    await legacyAgentNote(userId, `cap_legacy2_${userId}`);
    const { token } = await mint();
    const r = await rpc(token, 'update_note', { id: `cap_legacy2_${userId}`, text: 'x' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/before Eavesy recorded/);
  });

  it('a note saved now records its connection id and the connection’s name', async () => {
    await freshUser();
    const conn = await mint('Cursor');
    const saved = await tool(conn.token, 'save_note', { text: 'New' });
    expect(await note(saved.id)).toMatchObject({ source: 'web', app_name: 'Cursor', saved_by_connection_id: conn.id });
  });
});

// ---------------------------------------------------------------------------------------------
// 7. Ambiguous filing through save_note's context
// ---------------------------------------------------------------------------------------------

describe('filing by context', () => {
  async function setup() {
    const { userId } = await freshUser();
    await folder(userId, `pe_${userId}`, 'Eavesy', ['eavesy']);
    await folder(userId, `pd_${userId}`, 'Mac app', ['eavesy-desktop']);
    await folder(userId, `pw_${userId}`, 'Web');
    const { token } = await mint();
    return { userId, token };
  }

  it('a context naming "eavesy" on its own and "eavesy-desktop" is ambiguous and saved unfiled', async () => {
    const { token } = await setup();
    const saved = await tool(token, 'save_note', { text: 'x', context: 'eavesy and eavesy-desktop' });
    expect(saved.project).toBeNull();
    expect(saved.project_candidates?.map((c: { project: string }) => c.project).sort()).toEqual(['Eavesy', 'Mac app']);
  });

  it('"eavesy-desktop" alone files under Mac app and says which word matched', async () => {
    const { token } = await setup();
    expect(await tool(token, 'save_note', { text: 'x', context: 'repo eavesy-desktop' })).toMatchObject({ project: 'Mac app', project_from_context: true, project_matched_on: 'eavesy-desktop' });
  });

  it('two independent matches: unfiled, with both candidates and a pointer to set_project', async () => {
    const { token } = await setup();
    const saved = await tool(token, 'save_note', { text: 'x', context: 'eavesy web' });
    expect(saved.project).toBeNull();
    expect(saved.project_candidates).toHaveLength(2);
    expect(saved.note).toMatch(/set_project/);
  });

  it('an explicit project wins and the context is ignored; no match says so; bad contexts are refused', async () => {
    const { token } = await setup();
    expect(await tool(token, 'save_note', { text: 'x', project: 'Web', context: 'eavesy-desktop' })).toMatchObject({ project: 'Web' });
    expect((await tool(token, 'save_note', { text: 'x', project: 'Web', context: 'eavesy-desktop' })).project_from_context).toBeUndefined();
    expect(await tool(token, 'save_note', { text: 'x', context: 'unrelated words' })).toMatchObject({ project: null, note: expect.stringMatching(/No project matches/) });
    expect((await rpc(token, 'save_note', { text: 'x', context: 'y'.repeat(301) })).ok).toBe(false);
    expect((await rpc(token, 'save_note', { text: 'x', context: 42 })).ok).toBe(false);
  });

  it('a project with no match words is matched by its name as a word, so a folder like "my-web-app" files under "Web"', async () => {
    const { token } = await setup();
    expect(await tool(token, 'save_note', { text: 'x', context: 'my-web-app' })).toMatchObject({ project: 'Web', project_from_context: true });
  });
});
