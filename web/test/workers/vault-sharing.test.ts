// The vault among people who share a project (docs/vault.md, "In a project with other people"): who reads,
// changes and looks back at what, through agents and on the web. Synthetic users only.
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import * as mcpRepo from '../../src/db/repo/mcp';
import * as people from '../../src/db/repo/project-people';
import * as projects from '../../src/db/repo/projects';
import * as teams from '../../src/db/repo/teams';
import * as schema from '../../src/db/schema';
import { Route as CaptureRoute } from '../../src/routes/api/captures/$id';
import { Route as FileRoute } from '../../src/routes/api/vault/files/$id';
import { Route as NoteRoute } from '../../src/routes/api/vault/notes/$id';
import { createNote } from '../../src/server/captures/create-note';
import { handlePurgeAccount, rehomeRecentNotes } from '../../src/server/processing/cleanup';
import type { ProcessingEnv } from '../../src/server/processing/shared';
import { keepNote } from '../../src/server/captures/keep-note';
import { handler, insertUser, resetTables } from './support';

const testEnv = env as unknown as { DB: D1Database; AUDIO_BUCKET: R2Bucket; TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const actor = vi.hoisted(() => ({ userId: '' }));
vi.mock('@/server/auth', () => ({ resolveActor: async () => ({ userId: actor.userId, isAnonymous: false }) }));
vi.mock('@/server/drops-hub', async (original) => ({ ...(await original<object>()), publishSync: async () => undefined }));
vi.mock('../../src/server/drops-hub', async (original) => ({ ...(await original<object>()), publishSync: async () => undefined }));

const db = drizzle(testEnv.DB, { schema });
// Ada owns the project. Bo works in it, Vi views it, Cy is a team admin nobody added, Di is in no team.
const [ADA, BO, VI, CY, DI] = ['user_ada', 'user_bo', 'user_vi', 'user_cy', 'user_di'];
const NAMES: Record<string, string> = { [ADA]: 'Ada', [BO]: 'Bo', [VI]: 'Vi', [CY]: 'Cy', [DI]: 'Di' };

interface Note { id: string; title: string; text: string; project: string | null; updated_at: string; can_update: boolean; read_by?: string; teammate?: string; added_to_existing?: boolean; note?: string; files: { id: string; added_by: string }[]; linked_from: { id: string }[] }
interface Entry { who: string; did: string; text?: string; teammate?: string; earlier_version?: number }
interface Vault { projects?: { name: string; notes: number; your_access?: string }[]; notes: { id: string; title: string; saved_by: string; teammate?: string; only_you?: true }[]; log: Entry[] }

type Call = <T = Record<string, unknown>>(name: string, args?: Record<string, unknown>) => Promise<T>;
let project = '';
let ada: Call, bo: Call, vi_: Call, cy: Call, di: Call;

async function connect(userId: string): Promise<Call> {
  const { rawToken } = await mcpRepo.mintToken(db, { userId, name: `${NAMES[userId]}'s Claude`, scopes: ['read', 'write'] });
  await testEnv.DB.prepare("UPDATE mcp_tokens SET agent_mode = 'remember' WHERE user_id = ?").bind(userId).run();
  return async <T,>(name: string, args: Record<string, unknown> = {}) => {
    const response = await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rawToken}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
      { DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, AI: {}, VECTORIZE: {}, PROCESSING_QUEUE: { send: async () => undefined } } as unknown as Parameters<typeof mcpWorker.fetch>[1],
    );
    const { result } = await response.json<{ result: { isError?: boolean; content: { text: string }[] } }>();
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text) as T;
  };
}
const set = (userId: string, role: 'view' | 'work' | 'manage' | null) => people.set(db, { folderId: project, actorId: ADA, userId, role });
const save = (call: Call, title: string, text: string, more: Record<string, unknown> = { project: 'Launch' }) => call<Note>('save_note', { title, text, ...more });
const titles = async (call: Call, args: Record<string, unknown> = {}) => (await call<Vault>('open_vault', args)).notes.map((one) => one.title);

const as = (userId: string) => { actor.userId = userId; };
const ORIGIN = 'https://test';
const page = (id: string) => handler(CaptureRoute, 'GET')({ request: new Request(`${ORIGIN}/api/captures/${id}`), params: { id } });
const patch = (id: string, body: unknown) => handler(CaptureRoute, 'PATCH')({ request: new Request(`${ORIGIN}/api/captures/${id}`, { method: 'PATCH', body: JSON.stringify(body) }), params: { id } });
const drop = (id: string) => handler(CaptureRoute, 'DELETE')({ request: new Request(`${ORIGIN}/api/captures/${id}`, { method: 'DELETE' }), params: { id } });
const around = (id: string, query = '') => handler(NoteRoute, 'GET')({ request: new Request(`${ORIGIN}/api/vault/notes/${id}${query}`), params: { id } });
const attach = (id: string) => handler(NoteRoute, 'POST')({ request: new Request(`${ORIGIN}/api/vault/notes/${id}?name=a.txt`, { method: 'POST', headers: { origin: ORIGIN, 'content-length': '1' }, body: 'x' }), params: { id } });
const unfile = (id: string) => handler(FileRoute, 'DELETE')({ request: new Request(`${ORIGIN}/api/vault/files/${id}`, { method: 'DELETE', headers: { origin: ORIGIN } }), params: { id } });

beforeAll(async () => applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS));
beforeEach(async () => {
  await resetTables('vault_log', 'note_files', 'agent_memories', 'webhook_outbox', 'captures', 'rate_limits', 'mcp_tokens', 'agent_task_entries', 'agent_tasks', 'project_members', 'folders', 'team_invites', 'team_members', 'teams', 'users');
  for (const id of [ADA, BO, VI, CY, DI]) {
    await insertUser(id);
    await testEnv.DB.prepare('UPDATE users SET display_name = ? WHERE id = ?').bind(NAMES[id], id).run();
  }
  const team = await teams.create(db, { userId: ADA, name: 'Team' });
  await testEnv.DB.prepare(`INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?1, ?2, 'member', 2), (?1, ?3, 'member', 3), (?1, ?4, 'admin', 4)`).bind(team, BO, VI, CY).run();
  project = await projects.create(db, ADA, { name: 'Launch' });
  [ada, bo, vi_, cy, di] = await Promise.all([ADA, BO, VI, CY, DI].map(connect));
});

describe('a project with other people', () => {
  it('opens what is filed from then on to the people added, and nothing else to anyone', async () => {
    const early = await save(ada, 'Early', 'Filed while it was mine alone');
    expect(early.read_by).toBeUndefined();
    await set(BO, 'work');
    await set(VI, 'view');
    const plan = await save(ada, 'Plan', 'Zebra launch');
    expect(plan.read_by).toBe('all 3 people in this project');
    const personal = await save(ada, 'Diary', 'Zebra secret', {});

    for (const call of [bo, vi_]) {
      expect(await titles(call)).toEqual(['Plan']);
      expect(await titles(call, { query: 'zebra' })).toEqual(['Plan']);
      expect((await call<{ items: { id: string; teammate?: string }[] }>('search', { query: 'zebra' })).items).toMatchObject([{ id: plan.id, teammate: 'Ada' }]);
      expect((await call<{ items: { id: string }[] }>('recent')).items.map((one) => one.id)).toEqual([plan.id]);
      expect(await call('get', { id: plan.id })).toMatchObject({ text: 'Zebra launch', teammate: 'Ada', project: 'Launch' });
      for (const id of [early.id, personal.id]) await expect(call('get', { id })).rejects.toThrow('No');
    }
    for (const call of [cy, di]) {
      expect(JSON.stringify([await call('open_vault'), await call('vault_log'), await call('search', { query: 'zebra' })])).not.toMatch(/Plan|Early|Diary/);
      await expect(call('get', { id: plan.id })).rejects.toThrow('No');
      await expect(call('vault_log', { note_id: plan.id, version: 1 })).rejects.toThrow('No note');
      await expect(call('update_note', { id: plan.id, text: 'x' })).rejects.toThrow('No');
    }
    const mine = await ada<Vault>('open_vault', { project: 'Launch' });
    expect(mine.notes.find((one) => one.id === early.id)?.only_you).toBe(true);
    expect(mine.notes.find((one) => one.id === plan.id)?.only_you).toBeUndefined();
    expect((await bo<Vault>('open_vault')).projects).toEqual([expect.objectContaining({ name: 'Launch', notes: 1, your_access: 'work' })]);
  });

  it('lets someone who works there change an agent\'s note, under their own name, and a viewer only read', async () => {
    await set(BO, 'work');
    await set(VI, 'view');
    const plan = await save(ada, 'Plan', 'One');
    const added = await save(bo, 'Plan', 'Two', { project: 'Launch', add_to_existing: true });
    expect(added).toMatchObject({ id: plan.id, added_to_existing: true });
    const read = await bo<Note>('get', { id: plan.id });
    expect(read).toMatchObject({ text: 'One\n\nTwo\n', can_update: true });
    await bo('update_note', { id: plan.id, mode: 'replace', text: 'Three', if_updated_at: read.updated_at });
    await bo('rename', { id: plan.id, title: 'The plan' });
    await bo('attach_file', { note_id: plan.id, name: 'a.txt', text: 'x' });

    const seen = await ada<Note>('get', { id: plan.id });
    expect(seen).toMatchObject({ title: 'The plan', text: 'Three', files: [{ added_by: "Bo's Claude" }] });
    expect(seen.teammate).toBeUndefined();
    const { entries } = await ada<{ entries: Entry[] }>('vault_log', { note_id: plan.id });
    expect(entries.map(({ who, did, teammate }) => [who, did, teammate])).toEqual([
      ["Bo's Claude", 'attached a file to', 'Bo'], ["Bo's Claude", 'renamed', 'Bo'], ["Bo's Claude", 'rewrote', 'Bo'], ["Bo's Claude", 'added to', 'Bo'], ["Ada's Claude", 'created', undefined],
    ]);
    expect((await ada<Note>('vault_log', { note_id: plan.id, version: entries[2].earlier_version })).text).toBe('One\n\nTwo\n');

    expect(await vi_('get', { id: plan.id })).toMatchObject({ can_update: false });
    for (const [name, args] of [['update_note', { text: 'x' }], ['rename', { title: 'x' }]] as const) await expect(vi_(name, { id: plan.id, ...args })).rejects.toThrow('only view');
    await expect(vi_('attach_file', { note_id: plan.id, name: 'b.txt', text: 'x' })).rejects.toThrow('only view');
    // What a viewer keeps in the project is their own.
    const own = await save(vi_, 'Plan', 'Mine', { project: 'Launch', add_to_existing: true });
    expect(own).toMatchObject({ added_to_existing: false, read_by: 'only the user, though other people are in this project' });
    await expect(ada('get', { id: own.id })).rejects.toThrow('No');
    for (const call of [bo, vi_]) await expect(call('set_project', { id: plan.id, project: null })).rejects.toThrow('only they can move it');
  });

  it('keeps what a person wrote private when an agent files it, and shares it when they do', async () => {
    await set(BO, 'work');
    const wrote = await createNote({ userId: ADA, text: 'My own thoughts', title: 'Thoughts' });
    if (!wrote.ok) throw new Error(wrote.reason);
    expect(await ada('set_project', { id: wrote.id, project: 'Launch' })).toMatchObject({ read_by: expect.stringContaining('only the user'), note: expect.stringContaining('The user wrote this note') });
    expect(await titles(bo)).toEqual([]);

    as(ADA);
    expect(await (await page(wrote.id)).json()).toMatchObject({ canEdit: true, readers: { shared: false, people: 2, role: 'manage' } });
    expect((await patch(wrote.id, { shared: true })).status).toBe(200);
    expect(await titles(bo)).toEqual(['Thoughts']);
    // No agent rewrites what a person wrote, and one that files it again does not hide it.
    await expect(bo('update_note', { id: wrote.id, text: 'x' })).rejects.toThrow('A teammate wrote that note');
    await ada('set_project', { id: wrote.id, project: 'Launch' });
    expect(await titles(bo)).toEqual(['Thoughts']);
    expect((await patch(wrote.id, { shared: false })).status).toBe(200);
    expect(await titles(bo)).toEqual([]);
    // An agent's note is shared by filing it, and a memory never is.
    const loose = await save(ada, 'Loose', 'x', {});
    expect(await ada('set_project', { id: loose.id, project: 'Launch' })).toMatchObject({ read_by: 'all 2 people in this project' });
    await ada('remember', { topic: 'Tone', category: 'preference', text: 'Short sentences', project: 'Launch' });
    expect(await titles(bo)).toEqual(['Loose']);
    const memory = (await testEnv.DB.prepare('SELECT capture_id AS id FROM agent_memories').first<{ id: string }>())!;
    await ada('set_project', { id: memory.id, project: 'Launch' });
    expect((await patch(memory.id, { shared: true, folderId: null })).status).toBe(400);
    expect((await patch(memory.id, { shared: true, title: 'x' })).status).toBe(400);
    expect((await ada<Note>('get', { id: memory.id }))).toMatchObject({ project: 'Launch', title: expect.stringContaining('Tone') });
    expect(await titles(bo)).toEqual(['Loose']);
  });

  it('never shows what a note said, or where it was, before it was shared', async () => {
    await set(BO, 'work');
    const other = await projects.create(db, ADA, { name: 'Divorce' });
    const note = await save(ada, 'Old name', 'Private words', { project: 'Divorce' });
    await ada('update_note', { id: note.id, mode: 'replace', text: 'Clean words', if_updated_at: (await ada<Note>('get', { id: note.id })).updated_at });
    await ada('rename', { id: note.id, title: 'New name' });
    const [, { earlier_version: version }] = (await ada<{ entries: Entry[] }>('vault_log', { note_id: note.id })).entries;
    await ada('set_project', { id: note.id, project: 'Launch' });

    expect((await bo<Note>('get', { id: note.id })).text).toBe('Clean words');
    const everything = JSON.stringify([await bo('vault_log'), await bo('vault_log', { note_id: note.id }), await bo('open_vault'), await bo('open_vault', { project: 'Launch' })]);
    expect(everything).not.toMatch(/Private|Old name|Divorce/);
    await expect(bo('vault_log', { note_id: note.id, version })).rejects.toThrow('not kept');
    as(BO);
    expect((await around(note.id, `?version=${version}`)).status).toBe(404);
    // Shared, then moved on: the next project's people don't get the last one's history.
    await bo('update_note', { id: note.id, text: 'From Bo' });
    await ada('set_project', { id: note.id, project: 'Divorce' });
    // The project it left keeps a line of it, without saying where it went.
    const [left] = (await bo<{ entries: Entry[] }>('vault_log', { project: 'Launch' })).entries;
    expect(left).toMatchObject({ did: 'logged', text: 'Moved the note "New name" out of this project.' });
    expect(JSON.stringify(await bo('vault_log'))).not.toContain('Divorce');
    // One the others never saw leaves no line for them.
    const secret = await save(ada, 'Secret', 'x', { project: 'Launch' });
    await testEnv.DB.prepare('UPDATE captures SET shared = 0 WHERE id = ?').bind(secret.id).run();
    await ada('set_project', { id: secret.id, project: null });
    expect(JSON.stringify(await bo('vault_log'))).not.toContain('Secret');
    expect(JSON.stringify(await ada('vault_log', { project: 'Launch' }))).toContain('Secret');
    await people.set(db, { folderId: other, actorId: ADA, userId: VI, role: 'view' });
    await ada('set_project', { id: note.id, project: 'Divorce' });
    expect((await vi_<{ entries: Entry[] }>('vault_log', { note_id: note.id })).entries).toEqual([]);
    await expect(bo('get', { id: note.id })).rejects.toThrow('No');
  });

  it('shares the log of work and tasks, and ends with the person\'s place in the project', async () => {
    await set(BO, 'work');
    await set(VI, 'view');
    expect(await bo('log_work', { agent: 'Codex', text: 'Released 1.2', project: 'Launch' })).toMatchObject({ read_by: 'all 3 people in this project' });
    await bo('log_work', { agent: 'Codex', text: 'Bought milk' });
    await vi_('log_work', { agent: 'Codex', text: 'Looked around', project: 'Launch' });
    await bo('create_shared_task', { agent: 'Codex', title: 'Fix cart', brief: 'It empties', project: 'Launch' });
    const { entries } = await ada<{ entries: Entry[] }>('vault_log', { project: 'Launch' });
    expect(entries.map(({ who, did, teammate }) => [who, did, teammate])).toEqual([['Codex', 'created', 'Bo'], ['Codex', 'logged', 'Bo']]);
    expect(JSON.stringify(await ada('vault_log'))).not.toMatch(/milk|Looked/);

    const mine = await save(bo, 'By Bo', 'x');
    const theirs = await save(ada, 'By Ada', 'x');
    await set(BO, null);
    await expect(bo('get', { id: theirs.id })).rejects.toThrow('No');
    await expect(bo('get', { id: mine.id })).rejects.toThrow('No');
    expect(await ada('get', { id: mine.id })).toMatchObject({ project: 'Launch', saved_by: "Bo's Claude" });
    expect(JSON.stringify(await bo('vault_log'))).not.toContain('By Ada');
  });

  it.each(['is taken out of the project', 'leaves the team', 'is removed from the team', 'owned the project'])('keeps what someone shared, and only that, when they %s', async (how) => {
    await set(BO, 'work');
    const leaver = how === 'owned the project' ? ADA : BO;
    const [theirs, other] = leaver === ADA ? [ada, bo] : [bo, ada];
    const heir = leaver === ADA ? BO : ADA;
    const note = await save(theirs, 'Secret draft', 'Never for others', {});
    await theirs('update_note', { id: note.id, mode: 'replace', text: 'Fit to share', if_updated_at: (await theirs<Note>('get', { id: note.id })).updated_at });
    await theirs('rename', { id: note.id, title: 'Handbook' });
    await theirs('set_project', { id: note.id, project: 'Launch' });
    await theirs('attach_file', { note_id: note.id, name: 'a.txt', text: 'attached' });
    await theirs('update_note', { id: note.id, mode: 'replace', text: 'Fit to share, twice', if_updated_at: (await theirs<Note>('get', { id: note.id })).updated_at });
    const wrote = await createNote({ userId: leaver, text: 'By hand', title: 'By hand', folderId: project });
    if (!wrote.ok) throw new Error(wrote.reason);
    const personal = await save(theirs, 'Diary', 'x', {});
    as(leaver);
    const kept = await createNote({ userId: leaver, text: 'Kept back', title: 'Kept back', folderId: project });
    if (!kept.ok) throw new Error(kept.reason);
    expect((await patch(kept.id, { shared: false })).status).toBe(200);

    await theirs('log_work', { agent: 'Codex', text: 'Released 1.2', project: 'Launch' });
    await theirs('log_work', { agent: 'Codex', text: 'Bought milk' });

    if (how === 'is taken out of the project') await set(BO, null);
    else if (how === 'is removed from the team') await teams.removeMember(db, { teamId: (await testEnv.DB.prepare('SELECT id FROM teams').first<{ id: string }>())!.id, actorRole: 'owner', userId: BO });
    else await teams.depart(db, leaver);

    // The leaver: their private notes, out of the project, and nothing they shared.
    expect((await titles(theirs)).sort()).toEqual(['Diary', 'Kept back']);
    expect(await theirs('get', { id: kept.id })).toMatchObject({ project: null });
    for (const id of [note.id, wrote.id]) await expect(theirs('get', { id })).rejects.toThrow('No');
    await expect(theirs('vault_log', { note_id: note.id })).resolves.toEqual({ entries: [] });
    expect(JSON.stringify(await theirs('vault_log'))).not.toContain('Released');
    // The project: what was shared, by name, and nothing from before.
    const did = JSON.stringify(await other('vault_log'));
    expect(did).toContain('Released 1.2');
    expect(did).not.toContain('milk');
    const check = async () => {
      const read = await other<Note>('get', { id: note.id });
      expect(read).toMatchObject({ text: 'Fit to share, twice', project: 'Launch', can_update: true, saved_by: `${NAMES[leaver]}'s Claude`, files: [{ added_by: `${NAMES[leaver]}'s Claude` }] });
      expect((await other<{ text: string }>('get', { id: read.files[0].id })).text).toBe('attached');
      const { entries } = await other<{ entries: Entry[] }>('vault_log', { note_id: note.id });
      expect(entries.map((one) => one.did)).toEqual(['rewrote', 'attached a file to']);
      expect(JSON.stringify([entries, await other('vault_log')])).not.toMatch(/Secret|Never/);
      expect((await other<{ text: string }>('vault_log', { note_id: note.id, version: entries[0].earlier_version })).text).toBe('Fit to share');
    };
    await check();
    expect(await other('get', { id: wrote.id })).toMatchObject({ saved_by: NAMES[leaver], can_update: false });
    for (const id of [personal.id, kept.id]) await expect(other('get', { id })).rejects.toThrow('No');
    await other('update_note', { id: note.id, text: 'Carried on' });
    await other('update_note', { id: note.id, mode: 'replace', text: 'Fit to share, twice', if_updated_at: (await other<Note>('get', { id: note.id })).updated_at });
    await testEnv.DB.prepare('DELETE FROM vault_log WHERE capture_id = ? AND user_id = ? AND id > (SELECT min(id) + 1 FROM vault_log WHERE capture_id = ? AND user_id = ?)').bind(note.id, heir, note.id, heir).run();

    // Their bytes come along, so they outlive the leaver's account. One case leaves the move to the purge itself.
    const env_ = { ...testEnv, VECTORIZE: { deleteByIds: async () => undefined } } as unknown as ProcessingEnv;
    if (how !== 'leaves the team') expect(await rehomeRecentNotes(env_)).toBeGreaterThan(0);
    expect(how === 'leaves the team' ? 0 : await rehomeRecentNotes(env_)).toBe(0);
    await check();
    await handlePurgeAccount(leaver, db as unknown as Parameters<typeof handlePurgeAccount>[1], env_);
    expect((await testEnv.AUDIO_BUCKET.list({ prefix: `users/${leaver}/` })).objects).toEqual([]);
    expect((await other<Note>('get', { id: note.id })).text).toBe('Fit to share, twice');
    expect((await other<{ text: string }>('get', { id: (await other<Note>('get', { id: note.id })).files[0].id })).text).toBe('attached');
  });

  it('deletes what someone shared, bytes and all, when their account goes while they are in the project', async () => {
    await set(BO, 'work');
    const note = await save(bo, 'Handbook', 'By Bo', { project: 'Launch' });
    const mine = await save(ada, 'Agenda', 'By Ada', { project: 'Launch' });
    const env_ = { ...testEnv, VECTORIZE: { deleteByIds: async () => undefined } } as unknown as ProcessingEnv;
    await handlePurgeAccount(BO, db as unknown as Parameters<typeof handlePurgeAccount>[1], env_);
    await expect(ada('get', { id: note.id })).rejects.toThrow('No');
    expect(await ada<Note>('get', { id: mine.id })).toMatchObject({ text: 'By Ada', project: 'Launch' });
    expect((await testEnv.AUDIO_BUCKET.list({ prefix: `users/${BO}/` })).objects).toEqual([]);
  });

  it('keeps the earlier version of a note edited while its bytes are on the move', async () => {
    await set(BO, 'work');
    const note = await save(bo, 'Handbook', 'First', { project: 'Launch' });
    await set(BO, null);
    const { updated_at } = await ada<Note>('get', { id: note.id });
    let edited = false;
    const bucket = new Proxy(testEnv.AUDIO_BUCKET, {
      get: (target, key) => key === 'put'
        ? async (...args: Parameters<R2Bucket['put']>) => {
            if (!edited) {
              edited = true;
              await ada('update_note', { id: note.id, mode: 'replace', text: 'Second', if_updated_at: updated_at });
            }
            return target.put(...args);
          }
        : (Reflect.get(target, key) as (...args: unknown[]) => unknown).bind(target),
    });
    await rehomeRecentNotes({ ...testEnv, AUDIO_BUCKET: bucket } as unknown as ProcessingEnv);
    expect(edited).toBe(true);
    expect((await ada<Note>('get', { id: note.id })).text).toBe('Second');
    const { entries } = await ada<{ entries: Entry[] }>('vault_log', { note_id: note.id });
    expect((await ada<{ text: string }>('vault_log', { note_id: note.id, version: entries[0].earlier_version })).text).toBe('First');
  });

  it('loses nothing when two runs move the same note at once', async () => {
    await set(BO, 'work');
    const note = await save(bo, 'Handbook', 'First', { project: 'Launch' });
    await set(BO, null);
    let other: Promise<number> | null = null;
    const bucket = new Proxy(testEnv.AUDIO_BUCKET, {
      get: (target, key) => key === 'put'
        ? async (...args: Parameters<R2Bucket['put']>) => {
            other ??= rehomeRecentNotes(testEnv as unknown as ProcessingEnv);
            expect(await other).toBe(1);
            return target.put(...args);
          }
        : (Reflect.get(target, key) as (...args: unknown[]) => unknown).bind(target),
    });
    expect(await rehomeRecentNotes({ ...testEnv, AUDIO_BUCKET: bucket } as unknown as ProcessingEnv)).toBe(0);
    const row = await testEnv.DB.prepare('SELECT r2_key FROM captures WHERE id = ?').bind(note.id).first<{ r2_key: string }>();
    expect(await (await testEnv.AUDIO_BUCKET.get(row!.r2_key))?.text()).toContain('First');
  });

  it('gives a teammate on the web the note, its files and its history, but not the move, the bin or its files\' removal', async () => {
    await set(BO, 'work');
    await set(VI, 'view');
    as(ADA);
    const made = await createNote({ userId: ADA, text: 'Agenda', title: 'Agenda', folderId: project });
    if (!made.ok) throw new Error(made.reason);
    const file = (await (await attach(made.id)).json()) as { id: string };

    as(BO);
    expect(await (await page(made.id)).json()).toMatchObject({ transcript: 'Agenda', teammate: 'Ada', canEdit: true, url: '' });
    expect((await patch(made.id, { text: 'Agenda, by Bo' })).status).toBe(200);
    expect((await attach(made.id)).status).toBe(201);
    expect((await patch(made.id, { folderId: null })).status).toBe(403);
    expect((await patch(made.id, { shared: false })).status).toBe(403);
    expect((await drop(made.id)).status).toBe(404);
    expect((await unfile(file.id)).status).toBe(403);

    as(VI);
    expect(await (await page(made.id)).json()).toMatchObject({ canEdit: false });
    expect((await patch(made.id, { text: 'x' })).status).toBe(403);
    expect((await attach(made.id)).status).toBe(403);

    as(ADA);
    const { history } = (await (await around(made.id)).json()) as { history: Entry[] };
    expect(history.map(({ who, did }) => `${who} ${did}`)).toEqual(['Bo attached a file to', 'Bo rewrote', 'the user attached a file to', 'the user created']);
    // Bo's edit does not run on into Ada's: each keeps the text it replaced.
    expect((await patch(made.id, { text: 'Agenda, by Ada' })).status).toBe(200);
    expect(await (await around(made.id, `?version=${history[1].earlier_version}`)).json()).toMatchObject({ text: 'Agenda' });
    // The assistant keeps one note a topic too, whoever's agent began it.
    const topic = await save(bo, 'Standup', 'One');
    expect(await keepNote({ userId: ADA, title: 'Standup', text: 'Two', folderId: project })).toMatchObject({ ok: true, id: topic.id, added: true });
    as(CY);
    expect((await page(made.id)).status).toBe(404);
  });
});
