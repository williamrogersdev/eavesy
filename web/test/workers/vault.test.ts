// The vault (docs/vault.md) through the MCP server and the REST API: projects, notes with files, links and
// earlier versions, and the log. Against a real D1 and R2, with synthetic users and tokens only.
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import * as mcpRepo from '../../src/db/repo/mcp';
import * as schema from '../../src/db/schema';
import { NOTE_OBJECT_GRACE_MS, NOTE_VERSIONS_KEPT, purgeDeleted, sweepOrphanedNoteObjects } from '../../src/server/processing/cleanup';
import type { ProcessingEnv } from '../../src/server/processing/shared';
import { LINK_MS } from '../../src/server/vault';

const testEnv = env as unknown as { DB: D1Database; AUDIO_BUCKET: R2Bucket; TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const db = drizzle(testEnv.DB, { schema });
const USER = 'user_vault';
const OTHER = 'user_vault_other';
const DAY = 86_400_000;

vi.mock('../../src/server/drops-hub', async (original) => ({ ...(await original<object>()), publishSync: async () => undefined }));

interface Entry { at: string; who: string; via?: string; did: string; project: string; text?: string; note?: { id: string; title: string }; task?: { title: string }; earlier_version?: number }
interface Vault {
  projects?: { name: string; notes: number }[];
  general?: { notes: number };
  project?: string;
  notes: { id: string; title: string; project: string; saved_by: string; may_belong_to?: string; files?: number }[];
  tasks?: { title: string }[];
  log: Entry[];
}
interface Note { id: string; title: string; text: string; project: string | null; updated_at: string; can_update: boolean; note?: string; added_to_existing?: boolean; files: { id: string; name: string; bytes: number }[]; links: { title: string; id: string | null }[]; linked_from: { id: string }[] }
interface Attached { id: string; attached: boolean; upload_url: string }

const send = (request: Request) =>
  mcpWorker.fetch(request, { DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, AI: {}, VECTORIZE: {}, PROCESSING_QUEUE: { send: async () => undefined } } as unknown as Parameters<typeof mcpWorker.fetch>[1]);

class Client {
  constructor(readonly token: string) {}
  static async connect(name: string, scopes: ('read' | 'write')[] = ['read', 'write'], userId = USER) {
    return new Client((await mcpRepo.mintToken(db, { userId, name, scopes })).rawToken);
  }
  async rpc(method: string, params: Record<string, unknown> = {}) {
    const response = await send(new Request('https://mcp.eavesy.com/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }));
    return (await response.json<{ result: { tools: { name: string; description: string }[]; instructions: string; isError?: boolean; content: { type: string; text: string; mimeType?: string }[] } }>()).result;
  }
  async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.rpc('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text) as T;
  }
  rest = (method: string, path: string, body?: unknown) =>
    send(new Request(`https://mcp.eavesy.com/v1${path}`, { method, headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  open = (args: Record<string, unknown> = {}) => this.call<Vault>('open_vault', args);
  log = (args: Record<string, unknown> = {}) => this.call<{ entries: Entry[]; next_before?: string }>('vault_log', args);
  save = (args: Record<string, unknown>) => this.call<Note>('save_note', args);
  read = (id: string) => this.call<Note>('get', { id });
}

let claude: Client;
let codex: Client;
beforeAll(async () => applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS));
beforeEach(async () => {
  await testEnv.DB.batch(
    ['project_members', 'team_members', 'teams', 'vault_log', 'note_files', 'agent_presence', 'agent_task_entries', 'agent_tasks', 'webhook_outbox', 'captures', 'rate_limits', 'mcp_tokens', 'folders', 'users'].map((table) => testEnv.DB.prepare(`DELETE FROM ${table}`)),
  );
  for (const id of [USER, OTHER]) {
    await testEnv.DB.prepare(`INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES (?, 'whisper', 'en', 0, 1, 1)`).bind(id).run();
  }
  claude = await Client.connect('Claude');
  codex = await Client.connect('Codex');
});

describe('finding the way around', () => {
  it('shows projects, General and the latest, then one project with its notes, tasks and log', async () => {
    expect(await claude.call('create_project', { name: 'Acme', about: 'The shop', match: ['acme-web'] })).toMatchObject({ name: 'Acme', created: true });
    await claude.save({ title: 'Checkout', text: 'Uses Stripe', project: 'Acme', agent: 'Claude Code · Mini' });
    const loose = await claude.save({ title: 'Idea', text: 'A faster acme-web build' });
    expect(loose.note).toContain('in General');
    await codex.call('create_shared_task', { agent: 'Codex', title: 'Fix cart', brief: 'It empties', project: 'Acme' });
    await codex.call('log_work', { agent: 'Codex', text: 'Released 1.2', project: 'acme' });

    const all = await codex.open();
    expect(all.projects).toEqual([expect.objectContaining({ name: 'Acme', about: 'The shop', notes: 1 })]);
    expect(all.general).toEqual({ notes: 1 });
    expect(all.notes.find(({ id }) => id === loose.id)).toMatchObject({ project: 'General', may_belong_to: 'Acme' });

    const acme = await codex.open({ project: 'Acme' });
    expect(acme.notes.map(({ title }) => title)).toEqual(['Checkout']);
    expect(acme.tasks).toEqual([expect.objectContaining({ title: 'Fix cart' })]);
    expect(acme.log.map(({ who, did }) => `${who} ${did}`)).toEqual(expect.arrayContaining(['Codex logged', 'Codex created', 'Claude Code · Mini created']));
    expect((await codex.open({ project: 'General' })).notes.map(({ id }) => id)).toEqual([loose.id]);
    expect((await codex.open({ query: 'STRIPE uses' })).notes.map(({ title }) => title)).toEqual(['Checkout']);
    await expect(codex.open({ project: 'Nope' })).rejects.toThrow('No project is named "Nope"');
  });

  it('shows how a long note ends, and leaves screen fields out of a note', async () => {
    const long = await claude.save({ title: 'Long', text: `Start. ${'middle '.repeat(100)}` });
    await claude.call('update_note', { id: long.id, text: 'Shipped on Tuesday.' });
    await claude.save({ title: 'Medium', text: `Start. ${'middle '.repeat(30)}The end.` });
    await claude.save({ title: 'Short', text: 'All of it.' });
    const { notes } = await codex.open();
    const byTitle = Object.fromEntries(notes.map((note) => [note.title, note]));
    expect(byTitle.Long).toMatchObject({ excerpt: expect.stringMatching(/^Start\./), latest: expect.stringMatching(/^…middle .*Shipped on Tuesday\.$/) });
    expect(byTitle.Medium).toMatchObject({ latest: expect.stringMatching(/^…middle .*The end\.$/) });
    expect(byTitle.Short).not.toHaveProperty('latest');
    const read = await claude.read(long.id);
    for (const field of ['width', 'bundle_id', 'ax_text', 'image_attached']) expect(read).not.toHaveProperty(field);
  });

  it('moves a note out of General and back, and its history goes with it', async () => {
    await claude.call('create_project', { name: 'Acme' });
    const note = await claude.save({ title: 'Idea', text: 'x' });
    await codex.call('set_project', { id: note.id, project: 'Acme' });
    await codex.call('rename', { id: note.id, title: 'Plan' });
    expect((await codex.log({ project: 'Acme' })).entries).toMatchObject([
      { who: 'Codex', did: 'renamed', text: 'It was "Idea".', note: { title: 'Plan' } },
      { who: 'Codex', did: 'moved', text: 'From General to Acme.' },
      { who: 'Claude', did: 'created' },
      { who: 'Claude', did: 'logged', text: 'Made this project.' },
    ]);
    await codex.call('set_project', { id: note.id, project: 'General', agent: 'Codex · Mini' });
    expect((await codex.open({ project: 'General' })).notes).toHaveLength(1);
    expect((await codex.log({ project: 'Acme' })).entries).toMatchObject([{ who: 'Codex · Mini', did: 'logged', text: 'Moved the note "Plan" out of this project.' }, { text: 'Made this project.' }]);
  });

  it('makes a project once, however many agents ask', async () => {
    const made = await Promise.all([claude, codex, claude].map((one) => one.call<{ created: boolean }>('create_project', { name: 'Acme' })));
    expect(made.filter(({ created }) => created)).toHaveLength(1);
    expect((await claude.open()).projects).toHaveLength(1);
    await expect(claude.call('create_project', { name: 'general' })).rejects.toThrow('Pick another name');
  });

  it('shares a project with the team only when its user may, and keeps what was there private', async () => {
    const share = (client: Client, name: string) => client.call('share_project', { project: name });
    await claude.call('create_project', { name: 'Acme' });
    await expect(share(claude, 'Acme')).rejects.toThrow('not in a team');

    await testEnv.DB.prepare(`INSERT INTO teams (id, name, created_by, created_at, updated_at) VALUES ('team_v', 'Team', ?, 1, 1)`).bind(USER).run();
    await testEnv.DB.prepare(`INSERT INTO team_members (team_id, user_id, role, created_at) VALUES ('team_v', ?, 'owner', 1), ('team_v', ?, 'admin', 2)`).bind(USER, OTHER).run();
    const mate = await Client.connect('Claude', undefined, OTHER);
    await claude.save({ title: 'Before', text: 'x', project: 'Acme' });
    await expect(mate.open({ project: 'Acme' })).rejects.toThrow('No project is named');

    expect(await share(claude, 'acme')).toMatchObject({ name: 'Acme', already_shared: false });
    await claude.save({ title: 'After', text: 'y', project: 'Acme' });
    expect((await mate.open({ project: 'Acme' })).notes.map(({ title }) => title)).toEqual(['After']);
    // The other account asking for the same name gets this one, not a second.
    expect(await mate.call('create_project', { name: 'Acme' })).toMatchObject({ created: false, shared_with_team: true });
    expect(await share(mate, 'Acme')).toMatchObject({ already_shared: true });
    expect((await mate.open()).projects).toHaveLength(1);
    // Making one never shares it, whatever is asked for.
    expect(await mate.call('create_project', { name: 'Site', share_with_team: true })).toMatchObject({ created: true, shared_with_team: false });
    expect(await share(mate, 'Site')).toMatchObject({ name: 'Site', already_shared: false });
    expect((await claude.open()).projects).toHaveLength(2);

    // Added to one project by name, even to manage it, is not enough to open it to everyone.
    await claude.call('create_project', { name: 'Mine' });
    await testEnv.DB.prepare(`INSERT INTO project_members (folder_id, user_id, team_id, role, created_at) SELECT f.id, u.id, 'team_v', 'manage', 1 FROM folders f, users u WHERE f.name = 'Mine' AND u.id IN (?, ?)`).bind(USER, OTHER).run();
    await expect(share(mate, 'Mine')).rejects.toThrow('belongs to someone else');
    // With one of their own by that name, theirs is the one shared.
    await testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, sort_order) VALUES ('proj_theirs', ?, 'Mine', 9)`).bind(OTHER).run();
    expect(await share(mate, 'Mine')).toMatchObject({ already_shared: false });
    expect(await testEnv.DB.prepare(`SELECT user_id FROM folders WHERE name = 'Mine' AND team_id IS NOT NULL`).all()).toMatchObject({ results: [{ user_id: OTHER }] });
    // The team has one now, and the first user their own: neither passes for the other.
    await expect(share(claude, 'Mine')).rejects.toThrow('another of their own by that name');

    const reader = await Client.connect('Reader', ['read']);
    await expect(share(reader, 'Acme')).rejects.toThrow('write access');
    const [tool] = (await claude.rpc('tools/list')).tools.filter(({ name }) => name === 'share_project');
    expect(tool).toMatchObject({ annotations: { readOnlyHint: false, destructiveHint: true } });
  });
});

describe('notes', () => {
  it('keep one note per topic in a project, whichever agent writes', async () => {
    await claude.call('create_project', { name: 'Acme' });
    const first = await claude.save({ title: 'Deploys', text: 'One', project: 'Acme', add_to_existing: true });
    const second = await codex.save({ title: 'deploys', text: 'Two', project: 'Acme', add_to_existing: true });
    expect(second).toMatchObject({ id: first.id, added_to_existing: true });
    // Without a project each agent keeps its own: one title there may mean two things.
    const loose = await claude.save({ title: 'Scratch', text: 'a', add_to_existing: true });
    expect((await codex.save({ title: 'Scratch', text: 'b', add_to_existing: true })).id).not.toBe(loose.id);
    // Two agents starting it at once still make one.
    const both = await Promise.all([claude, codex].map((one) => one.save({ title: 'Runbook', text: 'x', project: 'Acme', add_to_existing: true })));
    expect(both[0].id).toBe(both[1].id);
    expect((await claude.log({ note_id: both[0].id })).entries.map(({ did }) => did).sort()).toEqual(['added to', 'created']);
  });

  it('never add to a note the user wrote, even under the same title', async () => {
    await claude.call('create_project', { name: 'Acme' });
    const mine = await claude.save({ title: 'Deploys', text: 'Mine', project: 'Acme' });
    await testEnv.DB.prepare(`UPDATE captures SET saved_by_connection_id = NULL, app_name = NULL, note_author = 'person' WHERE id = ?`).bind(mine.id).run();
    expect((await codex.save({ title: 'Deploys', text: 'Two', project: 'Acme', add_to_existing: true })).id).not.toBe(mine.id);
    await expect(codex.call('update_note', { id: mine.id, text: 'x' })).rejects.toThrow('The user wrote that note');
    expect((await codex.read(mine.id)).can_update).toBe(false);
  });

  it('keep the text before a rewrite, and say who changed what', async () => {
    const { id } = await claude.save({ title: 'Plan', text: 'First plan' });
    await codex.call('update_note', { id, text: 'A line more', agent: 'Codex · Laptop' });
    const read = await codex.read(id);
    await codex.call('update_note', { id, text: 'New plan', mode: 'replace', if_updated_at: read.updated_at });
    const { entries } = await claude.log({ note_id: id });
    expect(entries).toMatchObject([{ who: 'Codex', did: 'rewrote' }, { who: 'Codex · Laptop', via: 'Codex', did: 'added to', text: 'A line more' }, { who: 'Claude', did: 'created' }]);
    expect(await claude.log({ note_id: id, version: entries[0].earlier_version })).toMatchObject({ text: 'First plan\n\nA line more\n' });
    expect((await claude.read(id)).text).toBe('New plan');
    await expect(claude.log({ note_id: id, version: 999_999 })).rejects.toThrow('not kept');
  });

  it('link to each other by title, the one in the same project first', async () => {
    await claude.call('create_project', { name: 'Acme' });
    const elsewhere = await claude.save({ title: 'Access', text: 'General one' });
    const beside = await claude.save({ title: 'Access', text: 'Acme one', project: 'Acme' });
    const from = await claude.save({ title: 'Runbook', text: 'See [[access|how to get in]] and [[Missing]].', project: 'Acme' });
    expect((await codex.read(from.id)).links).toEqual([{ title: 'Access', id: beside.id }, { title: 'Missing', id: null }]);
    expect((await codex.read(beside.id)).linked_from).toEqual([{ id: from.id, title: 'Runbook' }]);
    expect((await codex.read(elsewhere.id)).links).toEqual([]);
  });

  it('keep versions through the sweep, up to a number, and drop everything when purged', async () => {
    const sweepEnv = { DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET } as unknown as ProcessingEnv;
    const { id } = await claude.save({ title: 'Plan', text: 'v0' });
    const replace = async (text: string) => claude.call('update_note', { id, text, mode: 'replace', if_updated_at: (await claude.read(id)).updated_at });
    for (let i = 1; i <= 3; i += 1) await replace(`v${i}`);
    await claude.call('attach_file', { note_id: id, name: 'a.txt', text: 'file' });
    const objects = async () => (await testEnv.AUDIO_BUCKET.list({ prefix: `users/${USER}/captures/${id}` })).objects.length;
    expect(await objects()).toBe(5);
    await sweepOrphanedNoteObjects(sweepEnv, Date.now() + NOTE_OBJECT_GRACE_MS + 60_000);
    expect(await objects()).toBe(5);
    // More entries than are kept: the oldest texts go, their entries stay.
    await testEnv.DB.batch(Array.from({ length: NOTE_VERSIONS_KEPT }, (_, i) =>
      testEnv.DB.prepare(`INSERT INTO vault_log (user_id, capture_id, action, r2_key, created_at) VALUES (?, ?, 'rewrote', ?, 2)`).bind(USER, id, `x${i}`)));
    await sweepOrphanedNoteObjects(sweepEnv, Date.now() + NOTE_OBJECT_GRACE_MS + 60_000);
    expect(await objects()).toBe(2);
    await testEnv.DB.prepare('UPDATE captures SET deleted_at = 1 WHERE id = ?').bind(id).run();
    await purgeDeleted({ ...sweepEnv, PROCESSING_QUEUE: { send: async () => undefined, sendBatch: async () => undefined } } as unknown as ProcessingEnv, Date.now() + 90 * DAY);
    expect(await objects()).toBe(0);
    expect(await testEnv.DB.prepare('SELECT (SELECT count(*) FROM vault_log) + (SELECT count(*) FROM note_files) AS n').first()).toEqual({ n: 0 });
  });
});

describe('the log', () => {
  it('pages by time without losing entries written in the same moment, and filters by agent', async () => {
    await testEnv.DB.batch([1, 2, 2, 2, 3].map((at, i) => testEnv.DB.prepare(`INSERT INTO vault_log (user_id, action, agent, text, created_at) VALUES (?, 'logged', ?, ?, ?)`).bind(USER, i % 2 ? 'Codex' : 'Claude', `line ${i}`, at * DAY)));
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = await claude.log({ limit: 2, before });
      seen.push(...page.entries.map(({ text }) => text!));
      before = page.next_before;
    } while (before);
    expect(seen.sort()).toEqual(['line 0', 'line 1', 'line 2', 'line 3', 'line 4']);
    expect((await claude.log({ agent: 'codex' })).entries).toHaveLength(2);
    expect((await claude.log({ since: '1970-01-04' })).entries).toHaveLength(1);
  });

  it('logs a line once per request_id, files it by context, and refuses an empty or changed one', async () => {
    await claude.call('create_project', { name: 'Acme', match: ['acme-web'] });
    const line = { agent: 'Claude', text: 'Made the key', context: 'repo acme-web', request_id: 'request-1' };
    expect(await claude.call('log_work', line)).toMatchObject({ logged: true, project: 'Acme' });
    expect(await claude.call('log_work', line)).toMatchObject({ replayed: true });
    await expect(claude.call('log_work', { ...line, text: 'Other' })).rejects.toThrow('already used for a different line');
    await expect(claude.call('log_work', { agent: 'Claude', text: ' ' })).rejects.toThrow('text is required');
    expect((await claude.log({ project: 'Acme' })).entries).toHaveLength(2); // The other is the project being made.
  });
});

describe('files', () => {
  it('are sent as text or base64, listed on the note, and read back', async () => {
    const { id } = await claude.save({ title: 'Report', text: 'x' });
    const text = await claude.call<Attached>('attach_file', { note_id: id, name: 'dir/run.log', text: 'all good' });
    const image = await claude.call<Attached>('attach_file', { note_id: id, name: 'shot.png', base64: btoa('png') });
    expect((await codex.read(id)).files).toMatchObject([{ id: text.id, name: 'run.log', bytes: 8 }, { id: image.id, name: 'shot.png', content_type: 'image/png' }]);
    expect(await codex.call('get', { id: text.id })).toMatchObject({ kind: 'file', text: 'all good', note: { id } });
    expect((await codex.rpc('tools/call', { name: 'get', arguments: { id: image.id } })).content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect((await codex.log({ note_id: id })).entries[0]).toMatchObject({ did: 'attached a file to', text: 'shot.png' });
    await expect(claude.call('attach_file', { note_id: id, name: 'x', text: '' })).rejects.toThrow('empty');
    await expect(claude.call('attach_file', { note_id: id, name: 'x', base64: '***' })).rejects.toThrow('not valid');
    await expect(claude.call('attach_file', { note_id: 'cap_none', name: 'x', text: 'a' })).rejects.toThrow('No note has the id');
  });

  it('are sent to a link that works once, for one file, for a while, and come back as a download only', async () => {
    const { id } = await claude.save({ title: 'Report', text: 'x' });
    const place = await claude.call<Attached>('attach_file', { note_id: id, name: 'page "1".html' });
    expect(place.attached).toBe(false);
    expect((await claude.read(id)).files).toEqual([]);
    const put = (url: string, body = '<script>1</script>') => send(new Request(url, { method: 'PUT', body }));
    expect((await put(place.upload_url.replace(/sig=.{4}/, 'sig=0000'))).status).toBe(403);
    expect((await send(new Request(place.upload_url))).status).toBe(403);
    expect((await put(place.upload_url)).status).toBe(201);
    expect((await put(place.upload_url, 'again')).status).toBe(403);

    const { download_url } = await codex.call<{ download_url: string }>('get', { id: place.id });
    const got = await send(new Request(download_url));
    expect(await got.text()).toBe('<script>1</script>');
    expect(got.headers.get('content-type')).toBe('application/octet-stream');
    expect(got.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''page%20%221%22.html");
    // An upload link never downloads, nor the other way round.
    expect((await send(new Request(place.upload_url))).status).toBe(403);
    vi.useFakeTimers({ now: Date.now() + LINK_MS + 1000, toFake: ['Date'] });
    expect((await send(new Request(download_url))).status).toBe(403);
    vi.useRealTimers();
    // Nor once the note is deleted.
    const again = (await codex.call<{ download_url: string }>('get', { id: place.id })).download_url;
    await testEnv.DB.prepare('UPDATE captures SET deleted_at = 1 WHERE id = ?').bind(id).run();
    expect((await send(new Request(again))).status).toBe(403);
  });
});

describe('who may see and do what', () => {
  it('keeps one account’s vault from another', async () => {
    const theirs = await Client.connect('Claude', ['read', 'write'], OTHER);
    const note = await claude.save({ title: 'Private', text: 'x' });
    const file = await claude.call<Attached>('attach_file', { note_id: note.id, name: 'a.txt', text: 'a' });
    await claude.call('log_work', { agent: 'Claude', text: 'Secret work' });
    expect(await theirs.open()).toMatchObject({ projects: [], general: { notes: 0 }, notes: [], log: [], hint: expect.stringContaining('create_project') });
    for (const [tool, args] of [['get', { id: file.id }], ['vault_log', { note_id: note.id, version: 1 }], ['attach_file', { note_id: note.id, name: 'b', text: 'b' }], ['update_note', { id: note.id, text: 'b' }]] as const) {
      await expect(theirs.call(tool, args)).rejects.toThrow(/No (note|file|item) has the id/);
    }
    expect((await theirs.log({ note_id: note.id })).entries).toEqual([]);
    expect((await theirs.rest('GET', `/files/${file.id}`)).status).toBe(404);
  });

  it('lets a read-only connection look and never write', async () => {
    const reader = await Client.connect('Viewer', ['read']);
    const names = (await reader.rpc('tools/list')).tools.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(['open_vault', 'vault_log']));
    for (const tool of ['log_work', 'attach_file', 'create_project']) {
      expect(names).not.toContain(tool);
      await expect(reader.call(tool, {})).rejects.toThrow('needs write access');
    }
  });

  it('tells each connection what it may write unasked, as the user set it', async () => {
    const told = async (mode: string) => {
      await testEnv.DB.prepare('UPDATE mcp_tokens SET agent_mode = ?').bind(mode).run();
      return (await claude.rpc('initialize')).instructions;
    };
    expect(await told('remember')).toContain('Unasked, keep what is worth knowing later with save_note');
    expect(await told('recall')).toContain('save_note when the user wants notes');
    expect(await told('manual')).toContain('Write to it only when asked');
    const bytes = (value: string) => new TextEncoder().encode(value).length;
    for (const tool of (await claude.rpc('tools/list')).tools.filter(({ name }) => /vault|log_work|attach_file|create_project|_note$/.test(name))) expect(bytes(tool.description), tool.name).toBeLessThanOrEqual(2048);
  });

  it('works the same over the REST API', async () => {
    const json = async (response: Promise<Response>) => (await response).json<Record<string, never>>();
    expect((await claude.rest('POST', '/projects', { name: 'Acme' })).status).toBe(201);
    const note = await json(claude.rest('POST', '/notes', { text: 'Hello', title: 'Hi', project: 'Acme', agent: 'Script' }));
    const file = await json(claude.rest('POST', `/notes/${note.id}/files`, { name: 'a.txt', text: 'abc' }));
    expect(await (await claude.rest('GET', `/files/${file.id}`)).text()).toBe('abc');
    expect((await claude.rest('POST', '/vault/log', { agent: 'Script', text: 'Ran', project: 'Acme' })).status).toBe(201);
    expect(await json(claude.rest('GET', '/vault?project=Acme'))).toMatchObject({ project: 'Acme', notes: [{ title: 'Hi', files: 1 }] });
    expect(await json(claude.rest('GET', '/vault/log?project=Acme&limit=1'))).toMatchObject({ entries: [{ who: 'Script', did: 'logged' }], next_before: expect.any(String) });
    expect((await claude.rest('GET', '/vault?project=Nope')).status).toBe(400);
    expect((await claude.rest('GET', '/files/file_none')).status).toBe(404);
  });
});
