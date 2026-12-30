import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { AppDb } from '../client';
import { captures, folders, meetingBots, meetings, projectMembers, teamMembers, users } from '../schema';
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
      db.delete(projectMembers).where(member),
      // Their own recordings and notes stay theirs, outside a project they no longer see.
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
      .onConflictDoUpdate({ target: [projectMembers.folderId, projectMembers.userId], set: { teamId: team.teamId, role: args.role } }),
  ]);
  return 'ok';
}

/**
 * The writes, in order, that take `userId` out of every project they share, for when they leave their team.
 * A project of theirs that others work in goes to whoever can best run it: the team keeps its work.
 */
export function leaveQueries(db: AppDb, userId: string) {
  const next = sql`(SELECT pm.user_id FROM project_members pm INNER JOIN team_members tm ON tm.team_id = pm.team_id AND tm.user_id = pm.user_id
    WHERE pm.folder_id = folders.id AND pm.user_id <> ${userId}
    ORDER BY CASE pm.role WHEN 'manage' THEN 0 WHEN 'work' THEN 1 ELSE 2 END, pm.created_at, pm.user_id LIMIT 1)`;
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
