/**
 * Who reads and works on what in a project with other people in it (docs/shared-tasks.md, "Working with other people").
 *
 * A project shared with the team has everyone in it, those who join later too. Any other shows a team nothing:
 * someone with `manage` adds teammates to it one by one.
 * - `view` reads what is shared in it.
 * - `work` also files, claims, writes messages and logs.
 * - `manage` also adds and removes people.
 * Whoever the project belongs to manages it. Access ends with the row, or with the person's place in the team.
 *
 * Work is marked `shared` when it is filed in a project that has other people. What was filed before, and what
 * someone with `view` files, keeps no mark and stays its author's alone.
 *
 * Every check goes through here. Relative imports only: the MCP Worker uses this module directly.
 */
import { and, eq, inArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import * as schema from '../db/schema';
import { cleanText } from './agent-inbox';

type Db = DrizzleD1Database<typeof schema>;
export type ProjectRole = (typeof schema.projectMembers.$inferSelect)['role'];

/** Ids of the projects someone added `userId` to, while they are still in the team they were added from. */
export const joinedProjects = (userId: string | AnyColumn): SQL =>
  sql`(SELECT pm.folder_id FROM project_members pm INNER JOIN team_members tm ON tm.team_id = pm.team_id AND tm.user_id = pm.user_id WHERE pm.user_id = ${userId})`;

/** Rows `userId` may read: their own, and what is shared in projects they were added to. */
export const readable = (row: { userId: AnyColumn; folderId: AnyColumn; shared: AnyColumn }, userId: string): SQL =>
  sql`(${row.userId} = ${userId} OR (${row.shared} = 1 AND ${row.folderId} IN ${joinedProjects(userId)}))`;

/** `userId` and everyone in their team: whose rows theirs can be among. */
export const circle = (userId: string): SQL =>
  sql`(SELECT ${userId} UNION SELECT mate.user_id FROM team_members me INNER JOIN team_members mate ON mate.team_id = me.team_id WHERE me.user_id = ${userId})`;

/** Notes and captures `userId` may read. Only notes are ever shared; everything else is its owner's alone. */
export const readableCaptures = (userId: string): SQL =>
  sql`(${schema.captures.userId} IN ${circle(userId)} AND ${readable(schema.captures, userId)} AND ${schema.captures.deletedAt} IS NULL)`;

/** What someone with `view` is told when they try to change something. */
export const VIEW_ONLY = 'This user can only view this project, so nothing was changed. Someone who manages the project can let them work in it, on eavesy.com.';

export interface ProjectAccess {
  role: ProjectRole;
  /** Whether what this person files here is read by others. */
  shares: boolean;
  people: number;
}

/** What `userId` may do in a project other people are in. Null for one that is theirs alone, or that they were not added to. */
export async function projectAccess(db: Db, userId: string, folderId: string | null | undefined): Promise<ProjectAccess | null> {
  if (!folderId) return null;
  const { projectMembers: pm, teamMembers: tm } = schema;
  const rows = await db
    .select({ userId: pm.userId, role: pm.role })
    .from(pm)
    .innerJoin(tm, and(eq(tm.teamId, pm.teamId), eq(tm.userId, pm.userId)))
    .where(eq(pm.folderId, folderId));
  const role = rows.find((row) => row.userId === userId)?.role;
  if (!role || rows.length < 2) return null;
  return { role, shares: role !== 'view', people: rows.length };
}

/** What to call the people among `ids` other than `viewerId`: a teammate's agent must never pass for the user's own. */
export async function teammateNames(db: Db, viewerId: string, ids: (string | null)[]): Promise<Map<string, string>> {
  const others = [...new Set(ids)].filter((id): id is string => id !== null && id !== viewerId).slice(0, 60);
  if (!others.length) return new Map();
  const { users } = schema;
  const rows = await db.select({ id: users.id, name: users.displayName, email: users.email }).from(users).where(inArray(users.id, others));
  const names = new Map(rows.map((row) => [row.id, cleanText((row.name ?? '').replace(/\s+/g, ' '), 60) || row.email || 'A teammate']));
  return new Map(others.map((id) => [id, names.get(id) ?? 'A former teammate']));
}
