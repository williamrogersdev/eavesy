import { and, asc, eq, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm';
import type { AppDb } from '../client';
import { captures, folders, meetingBots, meetings, noteFiles, projectMembers, teamMembers, users, vaultLog } from '../schema';
import { membershipOf } from './teams';
import type { ProjectRole } from '@/server/project-sharing';

/**
 * Who is in a project, and changing it (what each may do: server/project-sharing.ts).
 * Whoever the project belongs to, and people with `manage`, add teammates one by one. Being the team's owner or
 * admin gives no say here.
 */
export type PeopleResult = 'ok' | 'not_found' | 'forbidden' | 'no_team' | 'not_in_team' | 'owner';

export interface ProjectPerson {
  userId: string;
  name: string | null;
  email: string | null;
  /** Null: in the team, and not in the project. */
  role: ProjectRole | null;
  owner: boolean;
}

/** The project's owner and the caller's own role in it, or null for someone with neither. */
async function standing(db: AppDb, folderId: string, userId: string) {
  const [row] = await db
    .select({ ownerId: folders.userId, role: projectMembers.role })
    .from(folders)
    .leftJoin(projectMembers, and(eq(projectMembers.folderId, folders.id), eq(projectMembers.userId, userId), sql`EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = ${projectMembers.teamId} AND tm.user_id = ${userId})`))
    .where(eq(folders.id, folderId))
    .limit(1);
  if (!row) return null;
  const role: ProjectRole | null = row.ownerId === userId ? 'manage' : row.role;
  return role ? { ownerId: row.ownerId, role } : null;
}

/** The project's people. Someone who manages it also sees the teammates they could add. */
export async function list(db: AppDb, args: { folderId: string; userId: string }): Promise<{ manages: boolean; people: ProjectPerson[] } | null> {
  const mine = await standing(db, args.folderId, args.userId);
  if (!mine) return null;
  const team = await membershipOf(db, args.userId);
  if (!team) return { manages: mine.role === 'manage', people: [] };
  const rows = await db
    .select({ userId: users.id, name: users.displayName, email: users.email, role: projectMembers.role })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .leftJoin(projectMembers, and(eq(projectMembers.folderId, args.folderId), eq(projectMembers.userId, teamMembers.userId), eq(projectMembers.teamId, teamMembers.teamId)))
    .where(eq(teamMembers.teamId, team.teamId))
    .orderBy(asc(teamMembers.createdAt), asc(users.id));
  const people = rows.map((row) => ({ ...row, role: row.userId === mine.ownerId ? ('manage' as const) : row.role, owner: row.userId === mine.ownerId }));
  return { manages: mine.role === 'manage', people: mine.role === 'manage' ? people : people.filter((person) => person.role) };
}

/** Who runs project `folder` best without `userId`: managers first, then whoever has been in it longest. */
const nextOwner = (userId: string, folder: SQL) => sql`(SELECT pm.user_id FROM project_members pm INNER JOIN team_members tm ON tm.team_id = pm.team_id AND tm.user_id = pm.user_id
    WHERE pm.folder_id = ${folder} AND pm.user_id <> ${userId}
    ORDER BY CASE pm.role WHEN 'manage' THEN 0 WHEN 'work' THEN 1 ELSE 2 END, pm.created_at, pm.user_id LIMIT 1)`;

/**
 * The writes, in order, that leave the notes and log lines `userId` shares in a project (or in all of theirs) with whoever it
 * belongs to once they are gone. They come before anything takes the person, or their notes, out of the project.
 * What the note said before it was shared keeps their id, so it stays unread. The bytes follow in
 * `rehomeNotes` (server/processing/cleanup.ts).
 */
export function handOverNotes(db: AppDb, userId: string, folderId?: string, now = Date.now(), only: SQL = sql`1`) {
  const heirIn = (folder: SQL) => sql`(SELECT CASE WHEN f.user_id <> ${userId} THEN f.user_id ELSE ${nextOwner(userId, sql`f.id`)} END FROM folders f WHERE f.id = ${folder})`;
  const heir = heirIn(sql`c.folder_id`);
  const theirs = sql`(SELECT pm.folder_id FROM project_members pm WHERE pm.user_id = ${userId}${folderId === undefined ? sql`` : sql` AND pm.folder_id = ${folderId}`} AND ${only})`;
  const kept = sql`c.user_id = ${userId} AND c.kind = 'note' AND c.shared = 1 AND c.deleted_at IS NULL
    AND c.folder_id IN ${theirs} AND ${heir} IS NOT NULL`;
  const keptIds = sql`(SELECT c.id FROM captures c WHERE ${kept})`;
  const heirOf = (id: SQL) => sql`(SELECT ${heir} FROM captures c WHERE c.id = ${id})`;
  const author = sql`coalesce(${vaultLog.authorId}, ${vaultLog.userId})`;
  return [
    db.update(noteFiles).set({ userId: heirOf(sql`note_files.capture_id`), authorId: sql`coalesce(${noteFiles.authorId}, ${noteFiles.userId})` }).where(sql`${noteFiles.captureId} IN ${keptIds}`),
    db.update(vaultLog).set({ userId: heirOf(sql`vault_log.capture_id`), authorId: author, requestKey: null }).where(and(eq(vaultLog.shared, true), sql`${vaultLog.captureId} IN ${keptIds}`)),
    db.update(vaultLog).set({ userId: heirIn(sql`vault_log.folder_id`), authorId: author, requestKey: null }).where(and(eq(vaultLog.userId, userId), eq(vaultLog.shared, true), isNull(vaultLog.captureId), sql`${vaultLog.folderId} IN ${theirs} AND ${heirIn(sql`vault_log.folder_id`)} IS NOT NULL`)),
    db.update(captures).set({
      userId: heirOf(sql`captures.id`),
      // Their words are never shown as the new owner's: a note they wrote is saved by them, by name.
      appName: sql`CASE WHEN ${captures.savedByConnectionId} IS NULL THEN coalesce((SELECT nullif(trim(u.display_name), '') FROM users u WHERE u.id = ${userId}), 'A former teammate') ELSE ${captures.appName} END`,
      // No Mac of the leaver's syncs it any more, and the new owner's Macs never had it.
      source: 'web',
      clientCaptureId: null,
      deviceId: null,
      updatedAt: now,
    }).where(sql`${captures.id} IN ${keptIds}`),
  ] as const;
}

/** Adds someone, changes what they may do, or with null takes them out. Anyone may take themselves out. */
export async function set(db: AppDb, args: { folderId: string; actorId: string; userId: string; role: ProjectRole | null }, now = Date.now()): Promise<PeopleResult> {
  const mine = await standing(db, args.folderId, args.actorId);
  if (!mine) return 'not_found';
  const leaving = args.role === null && args.userId === args.actorId;
  if (mine.role !== 'manage' && !leaving) return 'forbidden';
  if (args.userId === mine.ownerId) return 'owner';
  const member = and(eq(projectMembers.folderId, args.folderId), eq(projectMembers.userId, args.userId));
  if (args.role === null) {
    const lost = (table: typeof meetings | typeof captures | typeof meetingBots) =>
      and(eq(table.folderId, args.folderId), eq(table.userId, args.userId), sql`NOT EXISTS (SELECT 1 FROM folders f INNER JOIN team_members tm ON tm.team_id = f.team_id WHERE f.id = ${args.folderId} AND tm.user_id = ${args.userId})`);
    await db.batch([
      ...handOverNotes(db, args.userId, args.folderId, now),
      db.delete(projectMembers).where(member),
      // Everything else of theirs stays theirs, outside a project they no longer see.
      db.update(meetings).set({ folderId: null }).where(lost(meetings)),
      db.update(captures).set({ folderId: null }).where(lost(captures)),
      db.update(meetingBots).set({ folderId: null }).where(lost(meetingBots)),
    ]);
    return 'ok';
  }
  const team = await membershipOf(db, args.actorId);
  if (!team) return 'no_team';
  const inTeam = await db.select({ userId: teamMembers.userId }).from(teamMembers).where(and(eq(teamMembers.teamId, team.teamId), inArray(teamMembers.userId, [args.userId, mine.ownerId])));
  if (inTeam.length < 2) return 'not_in_team';
  await db.batch([
    db.insert(projectMembers).values({ folderId: args.folderId, userId: mine.ownerId, teamId: team.teamId, role: 'manage', createdAt: now })
      .onConflictDoUpdate({ target: [projectMembers.folderId, projectMembers.userId], set: { teamId: team.teamId, role: 'manage' } }),
    db.insert(projectMembers).values({ folderId: args.folderId, userId: args.userId, teamId: team.teamId, role: args.role, createdAt: now })
      .onConflictDoUpdate({ target: [projectMembers.folderId, projectMembers.userId], set: { teamId: team.teamId, role: args.role, viaTeam: false } }),
  ]);
  return 'ok';
}

/** A place for team members in the team's projects. Its owner manages a project, and so do the team's owners and admins. */
const teamPlaces = (db: AppDb, where: SQL, now: number) =>
  db.insert(projectMembers)
    .select(sql`SELECT f.id, tm.user_id, tm.team_id,
        CASE WHEN f.user_id = tm.user_id OR tm.role IN ('owner', 'admin') THEN 'manage' ELSE 'work' END,
        f.user_id <> tm.user_id, ${now}
      FROM folders f INNER JOIN team_members tm ON tm.team_id = f.team_id WHERE ${where}`)
    // Someone added by name keeps the level they were given.
    .onConflictDoNothing();

/** Brings what a team's people may do in its projects in line with their place in the team. Run it after a role changes. */
export const syncTeamRoles = (db: AppDb, teamId: string | SQL) =>
  db.update(projectMembers)
    .set({ role: sql`CASE WHEN EXISTS (SELECT 1 FROM folders f WHERE f.id = project_members.folder_id AND f.user_id = project_members.user_id)
        OR EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = project_members.team_id AND tm.user_id = project_members.user_id AND tm.role IN ('owner', 'admin'))
      THEN 'manage' ELSE 'work' END` })
    .where(and(sql`${projectMembers.teamId} = ${teamId}`, eq(projectMembers.viaTeam, true)));

/** Everyone in the team works in a project shared with it. Run it after the write that shares the project. */
export const openToTeam = (db: AppDb, folderId: string, now = Date.now()) => teamPlaces(db, sql`f.id = ${folderId}`, now);

/** Someone who joins a team works in every project shared with it. Run it after the write that adds them. */
export const joinTeamProjects = (db: AppDb, userId: string, now = Date.now()) => teamPlaces(db, sql`tm.user_id = ${userId}`, now);

/**
 * The writes, in order, for a project that stops being the whole team's: people who were in it only for that leave,
 * and what they shared stays with `ownerId`. They do nothing unless `closed`, which is read when they run.
 */
export async function closeToTeam(db: AppDb, args: { folderId: string; ownerId: string; closed: SQL }, now = Date.now()) {
  const leaving = await db.select({ userId: projectMembers.userId }).from(projectMembers)
    .where(and(eq(projectMembers.folderId, args.folderId), eq(projectMembers.viaTeam, true), ne(projectMembers.userId, args.ownerId)));
  const here = and(eq(projectMembers.folderId, args.folderId), args.closed);
  return [
    ...leaving.flatMap((person) => handOverNotes(db, person.userId, args.folderId, now, args.closed)),
    db.delete(projectMembers).where(and(here, eq(projectMembers.viaTeam, true), ne(projectMembers.userId, args.ownerId))),
    db.update(projectMembers).set({ role: 'manage', viaTeam: false }).where(and(here, eq(projectMembers.userId, args.ownerId))),
  ];
}

/**
 * The writes, in order, that take `userId` out of every project they share, for when they leave their team.
 * A project of theirs that others work in goes to whoever can best run it: the team keeps its work.
 */
export function leaveQueries(db: AppDb, userId: string) {
  const next = nextOwner(userId, sql`folders.id`);
  const lost = sql`(SELECT pm.folder_id FROM project_members pm INNER JOIN folders f ON f.id = pm.folder_id WHERE pm.user_id = ${userId} AND f.user_id <> ${userId})`;
  return [
    db.update(folders).set({ userId: sql`${next}` }).where(and(eq(folders.userId, userId), sql`${next} IS NOT NULL`)),
    db.update(projectMembers).set({ role: 'manage' }).where(and(ne(projectMembers.role, 'manage'), sql`${projectMembers.userId} = (SELECT f.user_id FROM folders f WHERE f.id = project_members.folder_id)`)),
    db.update(meetings).set({ folderId: null }).where(and(eq(meetings.userId, userId), sql`${meetings.folderId} IN ${lost}`)),
    db.update(captures).set({ folderId: null }).where(and(eq(captures.userId, userId), sql`${captures.folderId} IN ${lost}`)),
    db.update(meetingBots).set({ folderId: null }).where(and(eq(meetingBots.userId, userId), sql`${meetingBots.folderId} IN ${lost}`)),
    db.delete(projectMembers).where(eq(projectMembers.userId, userId)),
  ] as const;
}
