import { and, asc, eq, gt, lte, sql, type SQL } from 'drizzle-orm';
import type { AppDb } from '../client';
import { cleanList, parseStringList, PROJECT_LIMITS, type TeamContext } from '@/lib/projects';
import { pid } from '../ids';
import { handOverNotes, joinTeamProjects, leaveQueries, syncTeamRoles } from './project-people';
import { captures, folders, meetingBots, meetings, projectMembers, teamInvites, teamMembers, teams, users } from '../schema';

export type TeamRole = (typeof teamMembers.$inferSelect)['role'];
export type InviteRole = (typeof teamInvites.$inferSelect)['role'];

/** Members and open invitations one team may hold together. */
export const TEAM_SEAT_LIMIT = 50;
export const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_TEAM_NAME = 80;

/** Thrown with a code the API hands straight to the client. */
export class TeamError extends Error {
  constructor(readonly code: 'already_in_team' | 'not_in_team' | 'forbidden' | 'not_found' | 'team_full' | 'already_member' | 'last_owner') {
    super(code);
  }
}

/** Whether `actor` may remove `target` or change their role. Owners manage everyone; admins manage members. */
export function canManage(actor: TeamRole, target: TeamRole): boolean {
  if (actor === 'owner') return true;
  return actor === 'admin' && target === 'member';
}

/** Owners and admins invite people and rename the team. */
export function canInvite(role: TeamRole): boolean {
  return role !== 'member';
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface Membership {
  teamId: string;
  name: string;
  role: TeamRole;
  /** Whether they let the team's owners and admins see recordings they make. */
  sharesRecordings: boolean;
}

/** A member's own choice about their recordings. */
export async function setSharesRecordings(db: AppDb, args: { teamId: string; userId: string; sharesRecordings: boolean }) {
  await db.update(teamMembers).set({ sharesRecordings: args.sharesRecordings }).where(and(eq(teamMembers.teamId, args.teamId), eq(teamMembers.userId, args.userId)));
}

export async function membershipOf(db: AppDb, userId: string): Promise<Membership | null> {
  const rows = await db
    .select({ teamId: teams.id, name: teams.name, role: teamMembers.role, sharesRecordings: teamMembers.sharesRecordings })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(eq(teamMembers.userId, userId))
    .limit(1);
  return rows[0] ?? null;
}

/** Everyone in the team, with their email: teammates see who they share the team with. */
export async function listMembers(db: AppDb, teamId: string) {
  return await db
    .select({ userId: users.id, name: users.displayName, email: users.email, role: teamMembers.role, joinedAt: teamMembers.createdAt })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(eq(teamMembers.teamId, teamId))
    .orderBy(asc(teamMembers.createdAt));
}

export async function listInvites(db: AppDb, teamId: string, now = Date.now()) {
  return await db
    .select({ id: teamInvites.id, email: teamInvites.email, role: teamInvites.role, expiresAt: teamInvites.expiresAt })
    .from(teamInvites)
    .where(and(eq(teamInvites.teamId, teamId), gt(teamInvites.expiresAt, now)))
    .orderBy(asc(teamInvites.createdAt));
}

/**
 * Open invitations addressed to this email, with the team's name.
 * An invitation belongs to whoever signs in with that address, so the address on
 * the account must be one the sign-in provider verified (see `loadClerkIdentity`).
 */
export async function invitesFor(db: AppDb, email: string, now = Date.now()) {
  return await db
    .select({ id: teamInvites.id, teamName: teams.name, role: teamInvites.role, inviterEmail: users.email })
    .from(teamInvites)
    .innerJoin(teams, eq(teams.id, teamInvites.teamId))
    .leftJoin(users, eq(users.id, teamInvites.invitedBy))
    .where(and(eq(teamInvites.email, normalizeEmail(email)), gt(teamInvites.expiresAt, now)))
    .orderBy(asc(teamInvites.createdAt));
}

/** Makes a team with `userId` as its owner. One person is in one team: the unique index refuses a second. */
export async function create(db: AppDb, args: { userId: string; name: string }, now = Date.now()): Promise<string> {
  if (await membershipOf(db, args.userId)) throw new TeamError('already_in_team');
  const id = pid('team');
  try {
    await db.batch([
      db.insert(teams).values({ id, name: args.name, createdBy: args.userId, createdAt: now, updatedAt: now }),
      db.insert(teamMembers).values({ teamId: id, userId: args.userId, role: 'owner', createdAt: now }),
    ]);
  } catch (error) {
    // Two creates at once: the membership index let one through.
    if (await membershipOf(db, args.userId)) throw new TeamError('already_in_team');
    throw error;
  }
  return id;
}

export async function rename(db: AppDb, args: { teamId: string; name: string }, now = Date.now()) {
  await db.update(teams).set({ name: args.name, updatedAt: now }).where(eq(teams.id, args.teamId));
}

/**
 * Invites an email address, or renews and re-roles the invitation it already has.
 * One statement checks the seats and writes the row, so two invites at once can't
 * both take the last seat, and a second one for the same address renews the first.
 * A lapsed invitation holds no seat, so renewing one needs a free seat like a new one.
 */
export async function invite(
  db: AppDb,
  args: { teamId: string; email: string; role: InviteRole; invitedBy: string },
  now = Date.now(),
): Promise<string> {
  const email = normalizeEmail(args.email);
  const member = await db
    .select({ id: users.id })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.teamId, args.teamId), sql`lower(${users.email}) = ${email}`))
    .limit(1);
  if (member[0]) throw new TeamError('already_member');

  const rows = await db
    .insert(teamInvites)
    .select(sql`
      SELECT ${pid('tinv')}, ${args.teamId}, ${email}, ${args.role}, ${args.invitedBy}, ${now}, ${now + INVITE_TTL_MS}
      WHERE (SELECT count(*) FROM team_members WHERE team_id = ${args.teamId})
          + (SELECT count(*) FROM team_invites WHERE team_id = ${args.teamId} AND expires_at > ${now} AND email <> ${email})
          < ${TEAM_SEAT_LIMIT}
    `)
    .onConflictDoUpdate({
      target: [teamInvites.teamId, teamInvites.email],
      set: { role: sql`excluded.role`, expiresAt: sql`excluded.expires_at` },
    })
    .returning({ id: teamInvites.id });
  if (!rows[0]) throw new TeamError('team_full');
  return rows[0].id;
}

export async function revokeInvite(db: AppDb, args: { teamId: string; id: string }) {
  await db.delete(teamInvites).where(and(eq(teamInvites.id, args.id), eq(teamInvites.teamId, args.teamId)));
}

/** The invitation, only if it is open and addressed to this email. */
async function inviteFor(db: AppDb, args: { id: string; email: string }, now: number) {
  const rows = await db
    .select()
    .from(teamInvites)
    .where(and(eq(teamInvites.id, args.id), eq(teamInvites.email, normalizeEmail(args.email)), gt(teamInvites.expiresAt, now)))
    .limit(1);
  return rows[0] ?? null;
}

/** Joins the team an invitation is for. The caller's own email must be the invited one. */
export async function acceptInvite(db: AppDb, args: { id: string; userId: string; email: string }, now = Date.now()): Promise<string> {
  const found = await inviteFor(db, args, now);
  if (!found) throw new TeamError('not_found');
  if (await membershipOf(db, args.userId)) throw new TeamError('already_in_team');
  try {
    await db.batch([
      db.insert(teamMembers).values({ teamId: found.teamId, userId: args.userId, role: found.role, createdAt: now }),
      joinTeamProjects(db, args.userId, now),
      db.delete(teamInvites).where(eq(teamInvites.id, found.id)),
    ]);
  } catch (error) {
    if (await membershipOf(db, args.userId)) throw new TeamError('already_in_team');
    throw error;
  }
  return found.teamId;
}

export async function declineInvite(db: AppDb, args: { id: string; email: string }, now = Date.now()) {
  const found = await inviteFor(db, args, now);
  if (found) await db.delete(teamInvites).where(eq(teamInvites.id, found.id));
}

async function roleIn(db: AppDb, teamId: string, userId: string): Promise<TeamRole | null> {
  const rows = await db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
    .limit(1);
  return rows[0]?.role ?? null;
}

/** True while the team has an owner besides the row being changed. Part of the write itself, so two owners can't demote or remove each other at once. */
const anotherOwner = (teamId: string) =>
  sql`(SELECT count(*) FROM team_members o WHERE o.team_id = ${teamId} AND o.role = 'owner') > 1`;

/** Changes someone's role. Only an owner does this, and the last owner can't be demoted. */
export async function setRole(db: AppDb, args: { teamId: string; actorRole: TeamRole; userId: string; role: TeamRole }) {
  if (args.actorRole !== 'owner') throw new TeamError('forbidden');
  const change = db
    .update(teamMembers)
    .set({ role: args.role })
    .where(
      and(
        eq(teamMembers.teamId, args.teamId),
        eq(teamMembers.userId, args.userId),
        sql`(${teamMembers.role} <> 'owner' OR ${args.role} = 'owner' OR ${anotherOwner(args.teamId)})`,
      ),
    )
    .returning({ userId: teamMembers.userId });
  const [changed] = await db.batch([change, syncTeamRoles(db, args.teamId)]);
  if (changed[0]) return;
  throw new TeamError((await roleIn(db, args.teamId, args.userId)) ? 'last_owner' : 'not_found');
}

/** Removes someone else from the team. To leave yourself, use `depart`. */
export async function removeMember(db: AppDb, args: { teamId: string; actorRole: TeamRole; userId: string }) {
  const target = await roleIn(db, args.teamId, args.userId);
  if (!target) throw new TeamError('not_found');
  if (!canManage(args.actorRole, target)) throw new TeamError('forbidden');
  // Only while they still hold the role the permission check saw.
  const removed = await db
    .delete(teamMembers)
    .where(
      and(
        eq(teamMembers.teamId, args.teamId),
        eq(teamMembers.userId, args.userId),
        eq(teamMembers.role, target),
        sql`(${teamMembers.role} <> 'owner' OR ${anotherOwner(args.teamId)})`,
      ),
    )
    .returning({ userId: teamMembers.userId });
  if (removed[0]) {
    // The team keeps its projects, so they leave the removed member's recordings, captures and bots.
    // If this fails they still have no access: that needs the place in the team they just lost.
    await db.batch([
      ...handOverNotes(db, args.userId),
      ...unfile(
        db,
        (table) => sql`${table.userId} = ${args.userId} AND ${table.folderId} IN (SELECT f.id FROM folders f WHERE f.team_id = ${args.teamId})
          AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = ${args.teamId} AND m.user_id = ${args.userId})`,
      ),
      ...leaveQueries(db, args.userId),
    ]);
    return;
  }
  // Nothing went: they left, their role changed under us, or they are the last owner.
  const current = await roleIn(db, args.teamId, args.userId);
  if (!current) throw new TeamError('not_found');
  throw new TeamError(current === 'owner' && target === 'owner' ? 'last_owner' : 'forbidden');
}

/**
 * The writes, in order, for `userId` leaving their team or having their account deleted.
 * A team keeps an owner: if they were the only one, the longest-standing admin
 * (else member) becomes it. A team left with nobody is deleted with its invitations.
 * Run them in one batch, alone (`depart`) or with other writes that must land together.
 */
export function departQueries(db: AppDb, userId: string) {
  const noMembersLeft = sql.raw(`NOT IN (SELECT team_id FROM team_members)`);
  // The team's projects the leaver can no longer use: all of them while anyone else stays
  // (the team keeps even the ones they made), and only other people's if they were the last.
  const lostProjects = sql`(SELECT f.id FROM folders f WHERE f.team_id = (SELECT team_id FROM team_members WHERE user_id = ${userId})
    AND (f.user_id <> ${userId} OR EXISTS (SELECT 1 FROM team_members o WHERE o.team_id = f.team_id AND o.user_id <> ${userId})))`;
  // Projects of a team left with nobody, which go back to whoever made them.
  const orphanedProjects = sql`(SELECT f.id FROM folders f WHERE f.team_id IS NOT NULL AND f.team_id ${noMembersLeft})`;
  return [
    ...unfile(db, (table) => sql`${table.userId} = ${userId} AND ${table.folderId} IN ${lostProjects}`),
    ...leaveQueries(db, userId),
    db.update(teamMembers).set({ role: 'owner' }).where(sql`rowid = (
      SELECT next.rowid FROM team_members next
      WHERE next.team_id = (SELECT team_id FROM team_members WHERE user_id = ${userId} AND role = 'owner')
        AND next.user_id <> ${userId}
        AND NOT EXISTS (
          SELECT 1 FROM team_members other
          WHERE other.team_id = next.team_id AND other.role = 'owner' AND other.user_id <> ${userId}
        )
      ORDER BY (next.role = 'admin') DESC, next.created_at ASC, next.user_id ASC
      LIMIT 1
    )`),
    syncTeamRoles(db, sql`(SELECT team_id FROM team_members WHERE user_id = ${userId})`),
    db.delete(teamMembers).where(eq(teamMembers.userId, userId)),
    db.delete(teamInvites).where(sql`team_id ${noMembersLeft}`),
    // A team left with nobody: its shared projects go back to whoever made them, out of anyone else's recordings.
    ...unfile(db, (table) => sql`${table.folderId} IN ${orphanedProjects} AND ${table.userId} <> (SELECT f.user_id FROM folders f WHERE f.id = ${table.folderId})`),
    db.update(folders).set({ teamId: null }).where(sql`team_id IS NOT NULL AND team_id ${noMembersLeft}`),
    db.delete(teams).where(sql`id ${noMembersLeft}`),
  ] as const;
}

type Filed = typeof meetings | typeof captures | typeof meetingBots;

/** Takes the rows `where` picks out of their project, in recordings, captures and scheduled bots alike. */
function unfile(db: AppDb, where: (table: Filed) => SQL) {
  return [
    db.update(meetings).set({ folderId: null }).where(where(meetings)),
    db.update(captures).set({ folderId: null }).where(where(captures)),
    db.update(meetingBots).set({ folderId: null }).where(where(meetingBots)),
  ] as const;
}

/** Leaves the team (see `departQueries`), as one transaction. What they shared stays, unlike when an account is deleted. */
export async function depart(db: AppDb, userId: string) {
  await db.batch([...handOverNotes(db, userId), ...departQueries(db, userId)]);
}

/** Deletes the team for everyone. Only an owner does this. */
export async function removeTeam(db: AppDb, args: { teamId: string; actorRole: TeamRole }) {
  if (args.actorRole !== 'owner') throw new TeamError('forbidden');
  const teamProjects = sql`(SELECT f.id FROM folders f WHERE f.team_id = ${args.teamId})`;
  await db.batch([
    // Shared projects go back to whoever made them, out of everyone else's recordings and scheduled bots.
    ...unfile(db, (table) => sql`${table.folderId} IN ${teamProjects} AND ${table.userId} <> (SELECT f.user_id FROM folders f WHERE f.id = ${table.folderId})`),
    db.update(folders).set({ teamId: null }).where(eq(folders.teamId, args.teamId)),
    ...unfile(db, (table) => sql`${table.folderId} IN (SELECT pm.folder_id FROM project_members pm WHERE pm.team_id = ${args.teamId}) AND ${table.userId} <> (SELECT f.user_id FROM folders f WHERE f.id = ${table.folderId})`),
    db.delete(projectMembers).where(eq(projectMembers.teamId, args.teamId)),
    db.delete(teamInvites).where(eq(teamInvites.teamId, args.teamId)),
    db.delete(teamMembers).where(eq(teamMembers.teamId, args.teamId)),
    db.delete(teams).where(eq(teams.id, args.teamId)),
  ]);
}

/** Drops every invitation nobody accepted in time. They are already hidden and hold no seat; the scheduled run clears the rows. */
export async function purgeExpiredInvites(db: AppDb, now = Date.now()) {
  await db.delete(teamInvites).where(lte(teamInvites.expiresAt, now));
}

/** The team's own context (what it does, its terms) as every member's transcripts and notes use it; null without a team or with none set. */
export async function contextFor(db: AppDb, userId: string): Promise<TeamContext | null> {
  const rows = await db
    .select({ name: teams.name, about: teams.about, vocabularyJson: teams.vocabularyJson })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(eq(teamMembers.userId, userId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const vocabulary = parseStringList(row.vocabularyJson);
  if (!row.about?.trim() && vocabulary.length === 0) return null;
  return { name: row.name, about: row.about, vocabulary };
}

/** The team's context as its editors see it, set or not. */
export async function contextOfTeam(db: AppDb, teamId: string): Promise<{ about: string | null; vocabulary: string[] }> {
  const row = (await db.select({ about: teams.about, vocabularyJson: teams.vocabularyJson }).from(teams).where(eq(teams.id, teamId)).limit(1))[0];
  return { about: row?.about ?? null, vocabulary: parseStringList(row?.vocabularyJson) };
}

/** Sets the team's context. Owners and admins only; the caller checks the role. */
export async function setContext(db: AppDb, args: { teamId: string; about?: string | null; vocabulary?: string[] }, now = Date.now()) {
  await db
    .update(teams)
    .set({
      ...(args.about !== undefined ? { about: args.about?.trim().slice(0, PROJECT_LIMITS.about) || null } : {}),
      ...(args.vocabulary !== undefined ? { vocabularyJson: JSON.stringify(cleanList(args.vocabulary)) } : {}),
      updatedAt: now,
    })
    .where(eq(teams.id, args.teamId));
}
