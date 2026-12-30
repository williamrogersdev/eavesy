// The vault's routes in the web app: what a signed-in person sees and changes, and that no one else's shows.
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database } from '@cloudflare/workers-types';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Route as FileRoute } from '../../src/routes/api/vault/files/$id';
import { Route as VaultRoute } from '../../src/routes/api/vault/index';
import { Route as LogRoute } from '../../src/routes/api/vault/log';
import { Route as NoteRoute } from '../../src/routes/api/vault/notes/$id';
import { createNote } from '../../src/server/captures/create-note';
import { handler, insertUser, resetTables } from './support';

const testEnv = env as unknown as { DB: D1Database; TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('@/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('unauthenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
}));
vi.mock('@/server/drops-hub', async (original) => ({ ...(await original<object>()), publishSync: async () => undefined }));

const MINE = 'user_vault_web';
const THEIRS = 'user_vault_web_other';
const ORIGIN = 'https://test';
const request = (path: string, init?: RequestInit) => new Request(`${ORIGIN}/api/vault${path}`, init);
const open = (query = '') => handler(VaultRoute, 'GET')({ request: request(query), params: {} });
const log = (query = '') => handler(LogRoute, 'GET')({ request: request(`/log${query}`), params: {} });
const note = (id: string, query = '') => handler(NoteRoute, 'GET')({ request: request(`/notes/${id}${query}`), params: { id } });
const add = (id: string, body: string, headers: Record<string, string> = { origin: ORIGIN }) =>
  handler(NoteRoute, 'POST')({ request: request(`/notes/${id}?name=a.html`, { method: 'POST', headers: { 'content-length': String(body.length), ...headers }, body }), params: { id } });
const download = (id: string) => handler(FileRoute, 'GET')({ request: request(`/files/${id}`), params: { id } });
const remove = (id: string, headers: Record<string, string> = { origin: ORIGIN }) => handler(FileRoute, 'DELETE')({ request: request(`/files/${id}`, { method: 'DELETE', headers }), params: { id } });

beforeAll(async () => applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS));
beforeEach(async () => {
  await resetTables('vault_log', 'note_files', 'webhook_outbox', 'captures', 'rate_limits', 'folders', 'users');
  await insertUser(MINE);
  await insertUser(THEIRS);
  await testEnv.DB.prepare("INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('proj_theirs', ?, 'Theirs', 1, 1)").bind(THEIRS).run();
  actor.userId = MINE;
});

describe('the vault in the web app', () => {
  it('keeps a file with a note, serves it only as a download, and removes it', async () => {
    const made = await createNote({ userId: MINE, text: 'See [[Nothing]].', title: 'Mine' });
    if (!made.ok) throw new Error(made.reason);
    const response = await add(made.id, '<script>1</script>');
    expect(response.status).toBe(201);
    const file = (await response.json()) as { id: string };
    const around = (await (await note(made.id)).json()) as { files: { id: string }[]; links: { title: string; id: string | null }[]; history: { who: string }[] };
    expect(around.files.map((one) => one.id)).toEqual([file.id]);
    expect(around.links).toEqual([{ title: 'Nothing', id: null }]);
    expect(around.history.map((entry) => entry.who)).toEqual(['the user', 'the user']);
    const got = await download(file.id);
    expect(got.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(got.headers.get('content-type')).not.toContain('html');
    expect((await remove(file.id, {})).status).toBe(403);
    expect((await remove(file.id)).status).toBe(200);
    expect((await download(file.id)).status).toBe(404);
  });

  it('refuses a file from another site, an empty one and one that is too large', async () => {
    const made = await createNote({ userId: MINE, text: 'a' });
    if (!made.ok) throw new Error(made.reason);
    expect((await add(made.id, 'x', { origin: 'https://evil.example' })).status).toBe(403);
    expect((await add(made.id, 'x', { origin: ORIGIN, 'content-length': '0' })).status).toBe(400);
    expect((await add(made.id, 'x', { origin: ORIGIN, 'content-length': String(26 * 1024 * 1024) })).status).toBe(413);
  });

  it('shows nothing of another account, and nothing to someone signed out', async () => {
    const made = await createNote({ userId: THEIRS, text: 'Secret', title: 'Secret' });
    if (!made.ok) throw new Error(made.reason);
    actor.userId = THEIRS;
    const file = (await (await add(made.id, 'x')).json()) as { id: string };
    actor.userId = MINE;
    expect(JSON.stringify([await (await open()).json(), await (await log()).json()])).not.toContain('Secret');
    const refused = [await note(made.id), await note(made.id, '?version=1'), await add(made.id, 'x'), await download(file.id), await remove(file.id), await open('?project=proj_theirs'), await log('?project=proj_theirs')];
    expect(refused.map((one) => one.status)).toEqual([404, 404, 404, 404, 404, 404, 404]);
    actor.userId = null;
    const out = [await open(), await log(), await note(made.id), await add(made.id, 'x'), await download(file.id), await remove(file.id)];
    expect(out.map((one) => one.status)).toEqual([401, 401, 401, 401, 401, 401]);
  });
});
