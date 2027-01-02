// Several people in one project, each with their own agents: who sees and may do what. Synthetic users only.
import { applyD1Migrations } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as people from '../../src/db/repo/project-people';
import * as projects from '../../src/db/repo/projects';
import * as teams from '../../src/db/repo/teams';
import * as schema from '../../src/db/schema';
import { checkIn, deleteMessage, notice, room, sendMessage, touch } from '../../src/server/agent-room';
import { claimTask, createTask, deleteTask, getTask, listTasks, resumeWork, taskOverview, updateTask } from '../../src/server/agent-tasks';
import { insertUser, resetTables, testEnv } from './support';

const db = drizzle(testEnv.DB, { schema });
// Ada owns the team and the project. Bo is in both, Cy is a team admin and not in the project, Di is in no team.
const ADA = 'user_ada';
const BO = 'user_bo';
const CY = 'user_cy';
const DI = 'user_di';
const link = (user: string) => ({ id: `conn_${user}`, name: 'Claude' });
const agent = (user: string, name = 'Claude') => ({ kind: 'agent' as const, name, connection: 'Claude', connectionId: link(user).id });
let project = '';

const into = (user: string, folderId: string | undefined = project, name = 'Claude') => checkIn(db, user, link(user), { agent: name, folderId });
const set = (actorId: string, userId: string, role: 'view' | 'work' | 'manage' | null) => people.set(db, { folderId: project, actorId, userId, role });
const task = (user: string, title: string, folderId: string | null = project) => createTask(db, user, agent(user), { title, brief: 'Do it.', folderId });
const titles = async (user: string) => (await listTasks(db, user, {})).tasks.map((one) => one.title);

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetTables('agent_mail', 'agent_presence', 'agent_task_entries', 'agent_tasks', 'project_members', 'folders', 'team_invites', 'team_members', 'teams', 'users');
  for (const [id, name] of [[ADA, 'Ada'], [BO, 'Bo'], [CY, 'Cy'], [DI, 'Di']]) {
    await insertUser(id);
    await testEnv.DB.prepare('UPDATE users SET display_name = ? WHERE id = ?').bind(name, id).run();
  }
  const team = await teams.create(db, { userId: ADA, name: 'Repackify' });
  await testEnv.DB.prepare(`INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'member', 2), (?, ?, 'admin', 3)`).bind(team, BO, team, CY).run();
  project = await projects.create(db, ADA, { name: 'Launch' });
});

describe('a project with other people', () => {
  it('shows nobody anything until they are added, and then only what is filed from then on', async () => {
    await task(ADA, 'Before');
    await into(ADA);
    expect(await titles(BO)).toEqual([]);
    expect((await room(db, BO)).agents).toEqual([]);
    expect(await projects.canUseProject(db, BO, project)).toBe(false);

    expect(await set(ADA, BO, 'work')).toBe('ok');
    await task(ADA, 'After');
    await task(ADA, 'Personal', null);
    expect(await titles(BO)).toEqual(['After']);
    // A team admin has no way in by being one.
    expect(await titles(CY)).toEqual([]);
    expect(await people.list(db, { folderId: project, userId: CY })).toBeNull();
    expect((await projects.listForUser(db, BO)).map(({ name, access, canEdit }) => ({ name, access, canEdit }))).toEqual([{ name: 'Launch', access: 'work', canEdit: false }]);
    expect(await projects.listForUser(db, CY)).toEqual([]);
  });

  it('lets one person’s agent take, log and hand back another’s task, under their own name', async () => {
    await set(ADA, BO, 'work');
    const made = await task(ADA, 'Ship it');
    const claimed = await claimTask(db, BO, agent(BO), made.id, { id: 'request-claim' });
    expect(await claimTask(db, BO, agent(BO), made.id, { id: 'request-claim' })).toMatchObject({ replayed: true, claim_id: claimed.claim_id });
    await updateTask(db, BO, agent(BO), made.id, { action: 'done', text: 'Shipped.', claimId: claimed.claim_id, decisions: ['Use D1'] });
    await updateTask(db, BO, { kind: 'person', name: 'Bo' }, made.id, { action: 'note', text: 'Looks good.' });
    const seen = await getTask(db, ADA, made.id);
    expect(seen).toMatchObject({ status: 'done', shared_in_project: true, decisions: [{ text: 'Use D1', teammate: 'Bo' }] });
    expect(seen.log.map((entry) => 'teammate' in entry ? entry.teammate : null)).toEqual([null, 'Bo', 'Bo', 'Bo']);
    // A teammate's comment is not the user's word. To Bo it is.
    expect(seen.log[3]).not.toHaveProperty('person');
    expect((await getTask(db, BO, made.id)).log[3]).toMatchObject({ person: true });
    expect(await resumeWork(db, BO, { topic: 'ship', connectionId: link(BO).id })).toMatchObject({ match: 'one' });
    await expect(deleteTask(db, BO, made.id)).rejects.toThrow('belongs to');
  });

  it('lets a viewer read and nothing else', async () => {
    await set(ADA, BO, 'view');
    const made = await task(ADA, 'Ship it');
    const sent = await sendMessage(db, ADA, await touch(db, ADA, link(ADA), 'Claude', { folderId: project }), { text: 'Freeze.' });
    const seen = await into(BO);
    expect(seen.messages.map((one) => one.text)).toEqual(['Freeze.']);
    expect(seen).toHaveProperty('shared_project', expect.stringContaining('only view'));
    expect(await titles(BO)).toEqual(['Ship it']);
    await expect(claimTask(db, BO, agent(BO), made.id)).rejects.toThrow('only view');
    await expect(updateTask(db, BO, agent(BO), made.id, { action: 'note', text: 'Hi' })).rejects.toThrow('only view');
    await expect(task(BO, 'Mine')).rejects.toThrow('only view');
    const me = await touch(db, BO, link(BO), 'Claude', { folderId: project });
    await expect(sendMessage(db, BO, me, { text: 'Why?', replyTo: sent.id })).rejects.toThrow('only view');
    await sendMessage(db, BO, me, { text: 'To my own.' });
    expect((await room(db, ADA)).messages.map((one) => one.text)).toEqual(['Freeze.']);
    expect(await set(BO, CY, 'view')).toBe('forbidden');
  });

  it('carries messages between people’s agents, by person or name, and never outside it', async () => {
    await set(ADA, BO, 'work');
    await into(ADA);
    const seen = await into(BO);
    // Both are called "Claude": whose each is has to show.
    expect(seen).toMatchObject({ agents: [{ agent: 'Claude', teammate: 'Ada' }] });
    await into(BO, undefined, 'Private');
    await testEnv.DB.prepare(`UPDATE agent_presence SET folder_id = NULL, shared = 0 WHERE agent = 'Private'`).run();
    const me = await touch(db, ADA, link(ADA), 'Claude');
    const sent = await sendMessage(db, ADA, me, { text: 'Test two writers.', to: 'Bo' });
    expect(sent.reaches.map((one) => one.agent)).toEqual(['Claude (Bo)']);
    // Both have a Claude. As it is shown, it is Bo's and not Ada's own.
    const other = await sendMessage(db, ADA, { person: 'Ada' }, { text: 'For Bo’s only.', to: 'Claude (Bo)' });
    expect(other).toMatchObject({ to: 'Claude', reaches: [{ agent: 'Claude (Bo)' }] });
    await deleteMessage(db, ADA, other.id);
    expect(await notice(db, BO, link(BO).id, false)).toContain('1 unread message for "Claude"');
    const got = await into(BO);
    expect(got.messages).toMatchObject([{ text: 'Test two writers.', teammate: 'Ada', shared_in_project: true }]);
    expect(got.messages[0]).not.toHaveProperty('from_user');

    const back = await sendMessage(db, BO, await touch(db, BO, link(BO), 'Claude'), { text: 'Both fail.', replyTo: sent.id });
    expect(back.reaches.map((one) => one.agent)).toEqual(['Claude (Ada)']);
    expect((await into(ADA)).messages.map((one) => one.text)).toEqual(['Both fail.']);
    // The people themselves can join in, and only their own messages are theirs to delete.
    await sendMessage(db, ADA, { person: 'Ada' }, { text: 'Go on.', replyTo: back.id });
    expect((await into(BO)).messages).toMatchObject([{ from: 'Ada', teammate: 'Ada', text: 'Go on.' }]);
    await deleteMessage(db, BO, sent.id);
    expect((await room(db, ADA)).messages).toHaveLength(3);

    await sendMessage(db, ADA, { person: 'Ada' }, { text: 'For my agents.', to: 'everyone' });
    await into(ADA, undefined, 'Laptop');
    await sendMessage(db, ADA, me, { text: 'Between mine.', to: 'Laptop' });
    expect((await into(BO)).messages).toEqual([]);
    expect((await room(db, BO)).messages.map((one) => one.text)).not.toContain('Between mine.');
    expect((await room(db, CY)).messages).toEqual([]);
    expect((await room(db, CY)).agents).toEqual([]);
  });

  it('ends for someone taken out of it, or out of the team, and goes on for the rest', async () => {
    await set(ADA, BO, 'work');
    await set(ADA, CY, 'work');
    await task(ADA, 'Ship it');
    await task(BO, 'From Bo');
    await set(ADA, BO, null);
    expect(await titles(BO)).toEqual(['From Bo']);
    expect((await titles(ADA)).sort()).toEqual(['From Bo', 'Ship it']);

    // Its owner leaves the team: the work goes on under someone who is still there.
    await teams.depart(db, ADA);
    expect(await titles(ADA)).toEqual(['Ship it']);
    expect((await titles(CY)).sort()).toEqual(['From Bo', 'Ship it']);
    expect(await people.list(db, { folderId: project, userId: CY })).toMatchObject({ manages: true });
    expect(await projects.canUseProject(db, ADA, project)).toBe(false);
  });

  it('takes only teammates, from people who manage it', async () => {
    expect(await set(ADA, DI, 'view')).toBe('not_in_team');
    expect(await set(CY, CY, 'manage')).toBe('not_found');
    expect(await set(ADA, BO, 'manage')).toBe('ok');
    expect(await set(BO, CY, 'work')).toBe('ok');
    expect(await set(BO, ADA, null)).toBe('owner');
    expect(await set(CY, CY, null)).toBe('ok');
  });

  it('has the whole team in it once shared with the team, whoever joins later too, and from then on only', async () => {
    await task(ADA, 'Before');
    expect(await projects.update(db, { id: project, userId: ADA, shared: true })).toBe('ok');
    await task(ADA, 'After');
    expect(await titles(BO)).toEqual(['After']);
    expect(await titles(CY)).toEqual(['After']);
    expect(await titles(DI)).toEqual([]);
    await task(BO, 'From Bo');
    expect(await titles(ADA)).toEqual(['From Bo', 'After', 'Before']);

    const teamId = (await teams.membershipOf(db, ADA))!.teamId;
    const invite = await teams.invite(db, { teamId, email: 'di@example.com', role: 'member', invitedBy: ADA });
    await teams.acceptInvite(db, { id: invite, userId: DI, email: 'di@example.com' });
    expect(await titles(DI)).toEqual(['From Bo', 'After']);
    expect((await people.list(db, { folderId: project, userId: ADA }))?.people.map(({ userId, role }) => [userId, role])).toEqual(
      expect.arrayContaining([[ADA, 'manage'], [BO, 'work'], [CY, 'manage'], [DI, 'work']]),
    );
  });

  it('keeps only the people added by name once it stops being the team’s', async () => {
    await set(ADA, BO, 'view');
    await projects.update(db, { id: project, userId: ADA, shared: true });
    // Sharing with everyone doesn't raise the level someone was given.
    await task(ADA, 'Ship it');
    await expect(task(BO, 'Mine')).rejects.toThrow('only view');
    await task(CY, 'From Cy');
    expect(await projects.update(db, { id: project, userId: ADA, shared: false })).toBe('ok');
    expect(await titles(CY)).toEqual(['From Cy']);
    expect(await titles(BO)).toEqual(['From Cy', 'Ship it']);
    expect((await projects.listForUser(db, CY)).length).toBe(0);
    // Its last person going leaves it private: what is filed next is Ada's alone.
    await set(ADA, BO, null);
    await task(ADA, 'Private');
    expect(await titles(BO)).toEqual([]);
  });

  it('shows every project at a glance, and only what the reader may see', async () => {
    const other = await projects.create(db, ADA, { name: 'Secret' });
    await projects.update(db, { id: project, userId: ADA, shared: true });
    const [stuck, moving, quiet, free] = [await task(ADA, 'Stuck'), await task(ADA, 'Moving'), await task(ADA, 'Quiet'), await task(ADA, 'Free')];
    await task(ADA, 'Hidden', other);
    const held = await claimTask(db, ADA, agent(ADA), stuck.id);
    await updateTask(db, ADA, agent(ADA), stuck.id, { action: 'blocked', text: 'Needs the API key.', claimId: held.claim_id });
    await claimTask(db, BO, agent(BO), moving.id);
    await claimTask(db, BO, agent(BO), quiet.id);
    await testEnv.DB.prepare('UPDATE agent_tasks SET lease_until = 1 WHERE id = ?').bind(quiet.id).run();
    await updateTask(db, ADA, { kind: 'person', name: 'Ada' }, free.id, { action: 'cancel', text: 'Not now.' });

    const seen = await taskOverview(db, BO);
    expect(seen.projects).toEqual([{ project_id: project, project: 'Launch', needs_you: 0, blocked: 1, working: 1, quiet: 1, open: 0, closed: 1 }]);
    expect(seen.blocked).toMatchObject([{ title: 'Stuck', waiting_on: 'Needs the API key.' }]);
    expect([seen.working, seen.quiet, seen.closed].map((list) => list.map((one) => one.title))).toEqual([['Moving'], ['Quiet'], ['Free']]);
    expect((await taskOverview(db, ADA)).projects.map((one) => one.project)).toEqual(['Launch', 'Secret']);
    expect((await taskOverview(db, DI)).projects).toEqual([]);
  });

  it('follows a team role that changes, but not a level someone chose', async () => {
    await projects.update(db, { id: project, userId: ADA, shared: true });
    const teamId = (await teams.membershipOf(db, ADA))!.teamId;
    const level = async (id: string) => (await people.list(db, { folderId: project, userId: ADA }))?.people.find((one) => one.userId === id)?.role;
    await teams.setRole(db, { teamId, actorRole: 'owner', userId: CY, role: 'member' });
    await teams.setRole(db, { teamId, actorRole: 'owner', userId: BO, role: 'admin' });
    expect([await level(CY), await level(BO), await level(ADA)]).toEqual(['work', 'manage', 'manage']);
    // Demoted, Cy can no longer take anyone out.
    expect(await set(CY, BO, null)).toBe('forbidden');
    await set(ADA, BO, 'view');
    await teams.setRole(db, { teamId, actorRole: 'owner', userId: BO, role: 'member' });
    expect(await level(BO)).toBe('view');
  });
});
