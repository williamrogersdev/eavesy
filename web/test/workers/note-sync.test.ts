import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import { handler, insertDeviceActor, requestBody, resetTables, row, sha256, testEnv } from './support';
import { Route as CapturesRoute } from '../../src/routes/api/captures';
import { Route as CaptureRoute } from '../../src/routes/api/captures/$id';
import { Route as DeviceCapturesRoute } from '../../src/routes/api/devices/captures/index';
import { Route as DeviceCaptureRoute } from '../../src/routes/api/devices/captures/$id';
import { Route as McpTokensRoute } from '../../src/routes/api/mcp-tokens';

/**
 * One note, three writers: the user on the web, the user on a Mac, and an
 * agent through MCP. Whatever order their writes land in, none is lost and
 * none is reported as saved when it was not.
 */

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));

const USER = 'user_sync';
const call = (route: { options: unknown }, method: string, url: string, init: RequestInit = {}, params: Record<string, string> = {}) =>
  handler(route, method)({ request: new Request(`https://eavesy.test${url}`, { method, ...init }), params });
const json = (body: unknown): RequestInit => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const mcpEnv = () => ({ DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, AI: {}, VECTORIZE: {} }) as unknown as Parameters<typeof mcpWorker.fetch>[1];
async function mintWriteKey(name = 'Claude'): Promise<string> {
  const response = await call(McpTokensRoute, 'POST', '/api/mcp-tokens', json({ name, scopes: ['write'] }));
  expect(response.status).toBe(201);
  return ((await response.json()) as { token: string }).token;
}
async function tool<T = Record<string, unknown>>(token: string, name: string, args: Record<string, unknown>): Promise<T> {
  const response = await mcpWorker.fetch(
    new Request('https://mcp.eavesy.com/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
    mcpEnv(),
  );
  const body = (await response.json()) as { result?: { isError?: boolean; content?: { text: string }[] } };
  const text = body.result?.content?.[0]?.text ?? '';
  if (body.result?.isError) throw new Error(text);
  return JSON.parse(text) as T;
}

/** What a Mac sends to change a note's text: the id it knows the note by, and the hash of the text it started from. */
function macPut(token: string, id: string, text: string, base?: string | null) {
  const bytes = new TextEncoder().encode(text);
  return call(DeviceCapturesRoute, 'PUT', '/api/devices/captures', {
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'text/markdown',
      'content-length': String(bytes.byteLength),
      'x-client-capture-id': id,
      ...(base === undefined || base === null ? {} : { 'x-base-sha256': base }),
    },
    body: requestBody(bytes),
  });
}
async function macPost(token: string, text: string): Promise<{ id: string; clientId: string }> {
  const bytes = new TextEncoder().encode(text);
  const clientId = crypto.randomUUID();
  const response = await call(DeviceCapturesRoute, 'POST', '/api/devices/captures', {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'text/markdown', 'content-length': String(bytes.byteLength), 'x-client-capture-id': clientId },
    body: requestBody(bytes),
  });
  expect(response.status).toBe(201);
  return { id: ((await response.json()) as { id: string }).id, clientId };
}
const stored = async (id: string) => ((await row('SELECT transcript FROM captures WHERE id = ?', id)) as { transcript: string }).transcript;

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await testEnv.DB.prepare('DELETE FROM rate_limits').run().catch(() => undefined);
  await resetTables('captures', 'mcp_tokens', 'device_tokens', 'devices', 'folders', 'users');
  actor.userId = USER;
});

describe('a note made on the server and edited on a Mac', () => {
  it('takes the Mac edit, addressed by the id the Mac knows it by', async () => {
    const mac = await insertDeviceActor(USER, 'device_sync');
    const agent = await mintWriteKey();
    const saved = await tool<{ id: string }>(agent, 'save_note', { text: '# Plan\n\n- one' });
    // The Mac pulls it: no client id, so it knows the note by the server's id.
    const listed = ((await (await call(DeviceCapturesRoute, 'GET', '/api/devices/captures', { headers: { authorization: `Bearer ${mac}` } })).json()) as {
      items: { id: string; clientCaptureId: string | null }[];
    }).items;
    expect(listed).toEqual([expect.objectContaining({ id: saved.id, clientCaptureId: null })]);

    const edited = await macPut(mac, saved.id, '# Plan\n\n- one\n- two from the Mac', await sha256('# Plan\n\n- one'));
    expect(edited.status).toBe(200);
    expect(await stored(saved.id)).toBe('# Plan\n\n- one\n- two from the Mac');
    // The agent reads what the Mac wrote.
    expect(await tool(agent, 'get', { id: saved.id })).toMatchObject({ text: '# Plan\n\n- one\n- two from the Mac' });
  });

  it('takes a Mac edit of a note written in the web app', async () => {
    const mac = await insertDeviceActor(USER, 'device_sync');
    const made = await call(CapturesRoute, 'POST', '/api/captures', json({ text: 'written on the web' }));
    const { id } = (await made.json()) as { id: string };
    expect((await macPut(mac, id, 'written on the web, then on the Mac', await sha256('written on the web'))).status).toBe(200);
    expect(await stored(id)).toBe('written on the web, then on the Mac');
  });

  it('never reaches another user’s note by its id', async () => {
    const mac = await insertDeviceActor(USER, 'device_sync');
    await insertDeviceActor('user_other', 'device_other');
    actor.userId = 'user_other';
    const theirs = (await (await call(CapturesRoute, 'POST', '/api/captures', json({ text: 'theirs' }))).json()) as { id: string };
    expect((await macPut(mac, theirs.id, 'mine now', await sha256('theirs'))).status).toBe(404);
    expect(await stored(theirs.id)).toBe('theirs');
  });

  it('refuses an id that is neither a Mac id nor a note id', async () => {
    const mac = await insertDeviceActor(USER, 'device_sync');
    for (const id of ['note-1', 'cap_', 'cap_../../x', 'meet_01ABCDEFGHJKMNPQRSTVWXYZ0']) {
      expect((await macPut(mac, id, 'x', await sha256('y'))).status).toBe(400);
    }
  });
});

describe('a Mac edit that started from older text', () => {
  it('does not erase an agent’s append: it is refused with the text it would have replaced', async () => {
    const mac = await insertDeviceActor(USER, 'device_sync');
    const agent = await mintWriteKey();
    const saved = await tool<{ id: string }>(agent, 'save_note', { text: '# Log\n\nFirst pass.' });
    const base = await sha256('# Log\n\nFirst pass.');
    const appended = await tool<{ updated_at: string }>(agent, 'update_note', { id: saved.id, text: 'Second pass.' });
    const withAppend = '# Log\n\nFirst pass.\n\nSecond pass.\n';
    expect(await stored(saved.id)).toBe(withAppend);

    // The Mac had not seen the append when the user edited the note there.
    const stale = await macPut(mac, saved.id, '# Log\n\nFirst pass, corrected.', base);
    expect(stale.status).toBe(409);
    const conflict = (await stale.json()) as { error: string; text: string; sha256: string; updatedAt: number };
    // The Mac gets what is there now, so it can keep both without another request.
    expect(conflict).toMatchObject({ error: 'conflict', text: withAppend, sha256: await sha256(withAppend), updatedAt: Date.parse(appended.updated_at) });
    expect(await stored(saved.id)).toBe(withAppend);

    // Starting from the text as it is now, the Mac's edit goes through.
    expect((await macPut(mac, saved.id, `${withAppend}\nThird, from the Mac.`, conflict.sha256)).status).toBe(200);
    expect(await stored(saved.id)).toBe(`${withAppend}\nThird, from the Mac.`);
  });

  it('does not erase a web edit of a note the Mac made', async () => {
    const mac = await insertDeviceActor(USER, 'device_sync');
    const { id, clientId } = await macPost(mac, 'groceries');
    const opened = (await (await call(CaptureRoute, 'GET', `/api/captures/${id}`, {}, { id })).json()) as { updatedAt: number };
    expect((await call(CaptureRoute, 'PATCH', `/api/captures/${id}`, json({ text: 'groceries\n- bread', ifUpdatedAt: opened.updatedAt }), { id })).status).toBe(200);

    const stale = await macPut(mac, clientId, 'groceries\n- milk', await sha256('groceries'));
    expect(stale.status).toBe(409);
    expect(await stored(id)).toBe('groceries\n- bread');
  });

  it('is taken when it is the text already there, as when a reply was lost and the Mac sends again', async () => {
    const mac = await insertDeviceActor(USER, 'device_sync');
    const { id, clientId } = await macPost(mac, 'v1');
    expect((await macPut(mac, clientId, 'v2', await sha256('v1'))).status).toBe(200);
    // The reply never arrived, so the Mac still thinks the server has v1.
    const again = await macPut(mac, clientId, 'v2', await sha256('v1'));
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id, unchanged: true });
  });

  it('refuses a malformed base, and from a Mac that sends none keeps the old rule: the last write wins', async () => {
    const mac = await insertDeviceActor(USER, 'device_sync');
    const { id, clientId } = await macPost(mac, 'v1');
    expect((await macPut(mac, clientId, 'v2', 'not-a-hash')).status).toBe(400);
    expect(await stored(id)).toBe('v1');
    // Macs built before the base was sent: their edits are still taken as they were.
    expect((await macPut(mac, clientId, 'v2', null)).status).toBe(200);
    expect(await stored(id)).toBe('v2');
  });

  it('a Mac download carries the hash of the text it holds', async () => {
    const mac = await insertDeviceActor(USER, 'device_sync');
    const agent = await mintWriteKey();
    const saved = await tool<{ id: string }>(agent, 'save_note', { text: 'ünïcödé ☕️\r\nline two' });
    const download = await call(DeviceCaptureRoute, 'GET', `/api/devices/captures/${saved.id}`, { headers: { authorization: `Bearer ${mac}` } }, { id: saved.id });
    const body = new TextDecoder().decode(await download.arrayBuffer());
    // Byte for byte what was saved, so the Mac's hash of it is the server's.
    expect(body).toBe('ünïcödé ☕️\r\nline two');
    expect((await macPut(mac, saved.id, 'edited', await sha256(body))).status).toBe(200);
  });
});

describe('a note whose text is only in R2', () => {
  it('is checked against the R2 text, so a stale edit is refused with it and a current one is taken', async () => {
    const mac = await insertDeviceActor(USER, 'device_r2');
    const id = 'cap_01JR2ANY00000000000000000A';
    await testEnv.AUDIO_BUCKET.put('r2only/note.md', 'kept in R2');
    await testEnv.DB.prepare(
      `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, transcript, transcript_status, created_at, updated_at)
       VALUES (?, ?, 'note', 'note', 'mac', 'Old', 'r2only/note.md', 'text/markdown', 10, NULL, 'none', 1, 1)`,
    ).bind(id, USER).run();

    const stale = await macPut(mac, id, 'from an empty copy', await sha256(''));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ text: 'kept in R2', sha256: await sha256('kept in R2') });
    expect(await (await testEnv.AUDIO_BUCKET.get('r2only/note.md'))?.text()).toBe('kept in R2');

    expect((await macPut(mac, id, 'kept in R2, then more', await sha256('kept in R2'))).status).toBe(200);
    expect(await stored(id)).toBe('kept in R2, then more');
  });
});

describe('who saved a web note', () => {
  it('a note saved before that was recorded is labelled so, never taken for the user or an assistant, and stays read-only to connections', async () => {
    await insertDeviceActor(USER, 'device_owner');
    const token = await mintWriteKey();
    // As save_note stored it before this branch: a web note with no connection and no author.
    await testEnv.AUDIO_BUCKET.put('legacy/note.md', 'an old agent log');
    await testEnv.DB.prepare(
      `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, transcript, transcript_status, created_at, updated_at)
       VALUES ('cap_01JLEGACY0000000000000000A', ?, 'note', 'note', 'web', 'Old log', 'legacy/note.md', 'text/markdown', 16, 'an old agent log', 'complete', 1, 1)`,
    ).bind(USER).run();

    const got = await tool<{ author_recorded?: boolean; saved_by?: string }>(token, 'get', { id: 'cap_01JLEGACY0000000000000000A' });
    expect(got.author_recorded).toBe(false);
    expect(got.saved_by).toBeUndefined();
    // Listed the same way, so `eavesy note list` does not call it the user's.
    const listed = await tool<{ items: { id: string; author_recorded?: boolean }[] } | { id: string; author_recorded?: boolean }[]>(token, 'recent', { kinds: ['note'] });
    const rows = Array.isArray(listed) ? listed : listed.items;
    expect(rows.find((item) => item.id === 'cap_01JLEGACY0000000000000000A')?.author_recorded).toBe(false);
    const page = (await (await call(CaptureRoute, 'GET', '/api/captures/cap_01JLEGACY0000000000000000A', {}, { id: 'cap_01JLEGACY0000000000000000A' })).json()) as { authorRecorded?: boolean };
    expect(page.authorRecorded).toBe(false);
    await expect(tool(token, 'update_note', { id: 'cap_01JLEGACY0000000000000000A', text: 'more' })).rejects.toThrow('saved before Eavesy recorded');
    expect(await stored('cap_01JLEGACY0000000000000000A')).toBe('an old agent log');
  });

  it('a note a person wrote on the web is marked as theirs, and a connection still cannot change it', async () => {
    await insertDeviceActor(USER, 'device_owner');
    const token = await mintWriteKey();
    const made = (await (await call(CapturesRoute, 'POST', '/api/captures', json({ text: 'mine' }))).json()) as { id: string };
    expect(await row('SELECT note_author FROM captures WHERE id = ?', made.id)).toEqual({ note_author: 'person' });
    const got = await tool<{ author_recorded?: boolean }>(token, 'get', { id: made.id });
    expect(got.author_recorded).toBeUndefined();
    const listed = await tool<{ items: { id: string; author_recorded?: boolean }[] } | { id: string; author_recorded?: boolean }[]>(token, 'recent', { kinds: ['note'] });
    const rows = Array.isArray(listed) ? listed : listed.items;
    expect(rows.find((item) => item.id === made.id)).toBeDefined();
    expect(rows.find((item) => item.id === made.id)?.author_recorded).toBeUndefined();
    const page = (await (await call(CaptureRoute, 'GET', `/api/captures/${made.id}`, {}, { id: made.id })).json()) as { authorRecorded?: boolean };
    expect(page.authorRecorded).toBeUndefined();
    await expect(tool(token, 'update_note', { id: made.id, text: 'more' })).rejects.toThrow('not saved by this connection');
  });
});

describe('one note from capture to agent and back', () => {
  it('a person writes Markdown on the web, a Mac and an agent both edit it, and nothing is lost', async () => {
    const mac = await insertDeviceActor(USER, 'device_flow');
    const agent = await mintWriteKey('Skydive');
    const markdown = '# Trip plan\n\n- [ ] book flights\n  - window seat\n1. pack\n\n```\ncode stays as typed\n```\n';

    // Written on the web: the text is stored exactly, the page says it was saved, and it is the person's.
    const made = (await (await call(CapturesRoute, 'POST', '/api/captures', json({ text: markdown }))).json()) as { id: string };
    expect(await stored(made.id)).toBe(markdown);
    const page = (await (await call(CaptureRoute, 'GET', `/api/captures/${made.id}`, {}, { id: made.id })).json()) as { title: string; transcript: string };
    expect(page).toMatchObject({ title: 'Trip plan', transcript: markdown });

    // An agent finds it by a word in it and reads it exactly.
    const found = await tool<{ id: string }[] | { items: { id: string }[] }>(agent, 'search', { query: 'flights' });
    const hits = Array.isArray(found) ? found : found.items;
    expect(hits.map((hit) => hit.id)).toContain(made.id);
    expect((await tool<{ text: string }>(agent, 'get', { id: made.id })).text).toBe(markdown);

    // The Mac brings it in by its server id and edits it from the text it read.
    const listed = ((await (await call(DeviceCapturesRoute, 'GET', '/api/devices/captures', { headers: { authorization: `Bearer ${mac}` } })).json()) as { items: { id: string }[] }).items;
    expect(listed.map((item) => item.id)).toContain(made.id);
    const macText = `${markdown}- [x] hotel\n`;
    expect((await macPut(mac, made.id, macText, await sha256(markdown))).status).toBe(200);
    expect((await tool<{ text: string }>(agent, 'get', { id: made.id })).text).toBe(macText);

    // The agent cannot change a person's note; it leaves its own beside it, and adds to that.
    await expect(tool(agent, 'update_note', { id: made.id, text: 'x' })).rejects.toThrow('not saved by this connection');
    const own = await tool<{ id: string }>(agent, 'save_note', { text: `Checked ${made.id}: flights still to book.` });
    await tool(agent, 'update_note', { id: own.id, text: 'Hotel is booked.' });
    const ownText = await stored(own.id);
    expect(ownText).toContain('flights still to book');
    expect(ownText).toContain('Hotel is booked.');

    // A Mac that missed the agent's addition is refused, and given the text to keep both.
    const stale = await macPut(mac, own.id, 'overwrite from an old copy', await sha256(`Checked ${made.id}: flights still to book.`));
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { text: string }).text).toBe(ownText);
    expect(await stored(own.id)).toBe(ownText);
  });
});
