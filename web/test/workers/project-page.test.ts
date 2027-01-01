// What a project's page is made of, for each person who may open it: only what they can read, and only from that project.
// Synthetic users only.
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database } from '@cloudflare/workers-types';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as people from '../../src/db/repo/project-people';
import * as projects from '../../src/db/repo/projects';
import * as teams from '../../src/db/repo/teams';
import * as schema from '../../src/db/schema';
import { Route as RoomRoute } from '../../src/routes/api/agent-room';
import { Route as TasksRoute } from '../../src/routes/api/agent-tasks';
import { Route as ProjectRoute } from '../../src/routes/api/projects/$id/index';
import { Route as ProjectsRoute } from '../../src/routes/api/projects/index';
import { Route as OverviewRoute } from '../../src/routes/api/projects/overview';
import { Route as VaultRoute } from '../../src/routes/api/vault/index';
import { Route as NoteRoute } from '../../src/routes/api/vault/notes/$id';
import { checkIn } from '../../src/server/agent-room';
import { createNote } from '../../src/server/captures/create-note';
import { handler, insertDeviceActor, insertUser, resetTables } from './support';

const testEnv = env as unknown as { DB: D1Database; TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('@/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('unauthenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
}));
vi.mock('@/server/drops-hub', async (original) => ({ ...(await original<object>()), publishSync: async () => undefined }));

const db = drizzle(testEnv.DB, { schema });
const ORIGIN = 'https://test';
// Ada owns the project. Bo works in it, Vi views it, Cy is a team admin nobody added.
const [ADA, BO, VI, CY] = ['user_ada', 'user_bo', 'user_vi', 'user_cy'];
type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>;
const get = (route: unknown, path: string) => (handler(route as never, 'GET') as Handler)({ request: new Request(`${ORIGIN}${path}`), params: {} });
const post = (route: unknown, path: string, body: object) =>
  (handler(route as never, 'POST') as Handler)({ request: new Request(`${ORIGIN}${path}`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body) }), params: {} });
const as = (userId: string | null) => { actor.userId = userId; };

let launch = '';
let other = '';
const vault = async (place = launch) => (await get(VaultRoute, `/api/vault?project=${place}`)).json() as Promise<{ notes: { title: string }[]; files?: { name: string; note: { title: string } }[] }>;
const room = async (place = launch) => (await get(RoomRoute, `/api/agent-room?project=${place}`)).json() as Promise<{ agents: { agent: string }[]; messages: { id: number; text: string }[] }>;
const tasks = async (place = launch) => ((await (await get(TasksRoute, `/api/agent-tasks?project=${place}`)).json()) as { tasks: { title: string }[] }).tasks.map((one) => one.title);
const overview = async () => ((await (await get(OverviewRoute, '/api/projects/overview')).json()) as { places: Record<string, { notes: number; tasks: number; agents: string[] }> }).places;
const say = (text: string, more: object = {}) => post(RoomRoute, '/api/agent-room', { action: 'send', text, ...more });
const add = (title: string, project?: string) => post(TasksRoute, '/api/agent-tasks', { action: 'create', title, brief: 'Goal', project });

async function note(userId: string, title: string, folderId: string | null) {
  const made = await createNote({ userId, text: title, title, folderId });
  if (!made.ok) throw new Error(made.reason);
  as(userId);
  const response = await (handler(NoteRoute as never, 'POST') as Handler)({
    request: new Request(`${ORIGIN}/api/vault/notes/${made.id}?name=${title}.txt`, { method: 'POST', headers: { origin: ORIGIN, 'content-length': '1' }, body: 'x' }),
    params: { id: made.id },
  });
  expect(response.status).toBe(201);
}

beforeAll(async () => applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS));
beforeEach(async () => {
  await resetTables('device_tokens', 'devices', 'agent_mail', 'agent_presence', 'vault_log', 'note_files', 'webhook_outbox', 'captures', 'rate_limits', 'agent_task_entries', 'agent_tasks', 'project_members', 'folders', 'team_invites', 'team_members', 'teams', 'users');
  for (const id of [ADA, BO, VI, CY]) await insertUser(id);
  const team = await teams.create(db, { userId: ADA, name: 'Team' });
  await testEnv.DB.prepare(`INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?1, ?2, 'member', 2), (?1, ?3, 'member', 3), (?1, ?4, 'admin', 4)`).bind(team, BO, VI, CY).run();
  launch = await projects.create(db, ADA, { name: 'Launch' });
  other = await projects.create(db, ADA, { name: 'Other' });
  // From before anyone was added: Ada's alone.
  await note(ADA, 'Early', launch);
  as(ADA);
  await add('Early task', launch);
  await say('Early words', { project: launch });
  await people.set(db, { folderId: launch, actorId: ADA, userId: BO, role: 'work' });
  await people.set(db, { folderId: launch, actorId: ADA, userId: VI, role: 'view' });
  await note(ADA, 'Plan', launch);
  await note(ADA, 'Elsewhere', other);
  await note(ADA, 'Loose', null);
  as(ADA);
  await add('Ship it', launch);
  await add('Other task', other);
  await add('Loose task');
  await say('To the launch', { project: launch });
  await say('To the other', { project: other });
  await say('To all');
  await checkIn(db, ADA, { id: 'c1', name: 'Claude' }, { agent: 'Claude', computer: 'mini', folderId: launch });
  // The same agent on another connection.
  await checkIn(db, ADA, { id: 'c2', name: 'Claude' }, { agent: 'Claude', computer: 'mini', folderId: launch });
  await checkIn(db, ADA, { id: 'c1', name: 'Claude' }, { agent: 'Claude', computer: 'laptop', folderId: other });
});

describe('a project page', () => {
  it('holds everything of its own project and nothing of another, and General what has none', async () => {
    as(ADA);
    const mine = await vault();
    expect(mine.notes.map((one) => one.title).sort()).toEqual(['Early', 'Plan']);
    expect(mine.files?.map((one) => [one.name, one.note.title]).sort()).toEqual([['Early.txt', 'Early'], ['Plan.txt', 'Plan']]);
    expect((await tasks()).sort()).toEqual(['Early task', 'Ship it']);
    const here = await room();
    expect(here.messages.map((one) => one.text)).toEqual(['To the launch', 'Early words']);
    expect(here.agents.map((one) => one.agent)).toEqual(['Claude · mini']);

    expect((await vault('general')).files?.map((one) => one.name)).toEqual(['Loose.txt']);
    expect(await tasks('general')).toEqual(['Loose task']);
    const general = await room('general');
    expect([general.messages.map((one) => one.text), general.agents]).toEqual([['To all'], []]);

    const places = await overview();
    expect(places[launch]).toMatchObject({ notes: 2, tasks: 2, agents: ['Claude · mini'] });
    expect(places.general).toMatchObject({ notes: 1, tasks: 1, agents: [] });
  });

  it('shows the people added only what was shared since, whichever level they have', async () => {
    for (const person of [BO, VI]) {
      as(person);
      const seen = await vault();
      expect(seen.notes.map((one) => one.title)).toEqual(['Plan']);
      expect(seen.files?.map((one) => one.name)).toEqual(['Plan.txt']);
      expect(await tasks()).toEqual(['Ship it']);
      expect((await room()).messages.map((one) => one.text)).toEqual(['To the launch']);
      const places = await overview();
      expect(Object.keys(places)).toEqual([launch]);
      expect(places[launch]).toMatchObject({ notes: 1, tasks: 1, agents: ['Claude · mini'] });
    }
  });

  it('lets someone who works there add to it, and keeps what a viewer writes to themselves', async () => {
    as(BO);
    expect((await add('From Bo', launch)).status).toBe(201);
    expect((await say('Bo says', { project: launch })).status).toBe(201);
    as(VI);
    expect((await add('From Vi', launch)).status).toBe(403);
    expect((await say('Vi says', { project: launch })).status).toBe(201);
    as(ADA);
    expect(await tasks()).toEqual(['From Bo', 'Ship it', 'Early task']);
    expect((await room()).messages.map((one) => one.text)).toEqual(['Bo says', 'To the launch', 'Early words']);
  });

  it('is closed to everyone else, on every part of it', async () => {
    const parts = () => Promise.all([
      get(VaultRoute, `/api/vault?project=${launch}`),
      get(RoomRoute, `/api/agent-room?project=${launch}`),
      get(TasksRoute, `/api/agent-tasks?project=${launch}`),
      say('Hello', { project: launch }),
      add('Mine', launch),
    ]);
    as(CY);
    expect((await parts()).map((one) => one.status)).toEqual([404, 404, 404, 404, 404]);
    expect(await overview()).toEqual({});
    as(null);
    expect([...(await parts()), await get(OverviewRoute, '/api/projects/overview')].map((one) => one.status)).toEqual([401, 401, 401, 401, 401, 401]);
    as(BO);
    await people.set(db, { folderId: launch, actorId: ADA, userId: BO, role: null });
    expect((await parts()).map((one) => one.status)).toEqual([404, 404, 404, 404, 404]);
    expect(await overview()).toEqual({});
  });

  it('keeps an answer in the project of the message it answers, from whichever page it is written', async () => {
    as(ADA);
    const { messages } = await room();
    const early = messages.find((one) => one.text === 'Early words')!;
    expect((await say('An answer', { replyTo: early.id })).status).toBe(201);
    expect((await room()).messages.map((one) => one.text)).toContain('An answer');
    as(BO);
    expect((await room()).messages.map((one) => one.text)).not.toContain('An answer');
  });

  it('keeps the name General for what has no project', async () => {
    as(ADA);
    const patch = (id: string, body: object) =>
      (handler(ProjectRoute as never, 'PATCH') as Handler)({ request: new Request(`${ORIGIN}/api/projects/${id}`, { method: 'PATCH', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body) }), params: { id } });
    expect((await post(ProjectsRoute, '/api/projects', { name: ' general ' })).status).toBe(400);
    expect((await patch(launch, { name: 'General' })).status).toBe(400);
    const before = await projects.create(db, ADA, { name: 'General' });
    expect((await patch(before, { name: 'General', about: 'Older' })).status).toBe(200);
    expect((await patch(before, { name: 'Renamed' })).status).toBe(200);
  });
});

it('puts a person’s own items on a ticket, from the website or from their Mac, which may only add', async () => {
  // The device belongs to a helper user until it is handed to Ada.
  const token = await insertDeviceActor('user_mac', 'mac');
  await testEnv.DB.prepare(`UPDATE device_tokens SET user_id = ?`).bind(ADA).run();
  const mac = (body: object, bearer = token) =>
    (handler(TasksRoute as never, 'POST') as Handler)({ request: new Request(`${ORIGIN}/api/agent-tasks`, { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }), params: {} });
  const shot = await createNote({ userId: ADA, text: 'Login page', title: 'Login page', folderId: null });
  const theirs = await createNote({ userId: BO, text: 'Private', title: 'Private', folderId: null });
  if (!shot.ok || !theirs.ok) throw new Error('not saved');

  // Nobody is signed in on the website: only the Mac's token says who this is.
  as(null);
  const made = (await (await mac({ action: 'create', title: 'Fix login', brief: 'Fix login', project: launch, refs: [shot.id] })).json()) as { id: string };
  expect((await mac({ action: 'note', id: made.id, text: 'Attached.', refs: [theirs.id] })).status).toBe(404);
  expect((await mac({ action: 'cancel', id: made.id })).status).toBe(403);
  expect((await mac({ action: 'create', title: 'No', brief: 'No', kind: 'decision' })).status).toBe(403);
  expect((await mac({ action: 'create', title: 'No', brief: 'No', replaces: made.id })).status).toBe(403);
  expect((await mac({ action: 'delete', id: made.id })).status).toBe(403);
  expect((await mac({ action: 'note', id: made.id, text: 'x' }, 'wrong')).status).toBe(401);

  as(BO);
  expect((await post(TasksRoute, '/api/agent-tasks', { action: 'note', id: made.id, text: 'Attached.', refs: [theirs.id] })).status).toBe(200);
  as(ADA);
  const read = (await (await get(TasksRoute, `/api/agent-tasks?id=${made.id}`)).json()) as { status: string; log: { refs?: { id: string }[] }[] };
  expect(read.status).toBe('open');
  expect(read.log.flatMap((entry) => entry.refs ?? []).map((ref) => ref.id).sort()).toEqual([shot.id, theirs.id].sort());
});
