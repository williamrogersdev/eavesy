import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import * as teamsRepo from '@/db/repo/teams';
import { PROJECT_LIMITS } from '@/lib/projects';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { type InviteEmailEnv, invitesAreEmailed } from '@/server/email/team-invite';
import { asCaller, callerEmail, requireManager, requireMembership } from '@/server/team-api';

const nameSchema = z.object({ name: z.string().trim().min(1).max(teamsRepo.MAX_TEAM_NAME) });
const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(teamsRepo.MAX_TEAM_NAME).optional(),
    about: z.string().max(PROJECT_LIMITS.about * 2).nullable().optional(),
    vocabulary: z.array(z.string().max(PROJECT_LIMITS.term * 2)).max(PROJECT_LIMITS.vocabulary * 2).optional(),
    /** The caller's own choice, whatever their role. */
    sharesRecordings: z.boolean().optional(),
  })
  .refine((body) => body.sharesRecordings !== undefined || body.name !== undefined || body.about !== undefined || body.vocabulary !== undefined);

export const Route = createFileRoute('/api/team')({
  server: {
    handlers: {
      /** The caller's team with its people, and the invitations waiting for them. `?waiting=1` is only the invitations they can accept now. */
      GET: async ({ request }) =>
        asCaller(async ({ userId, db }) => {
          const membership = await teamsRepo.membershipOf(db, userId);
          const waitingOnly = new URL(request.url).searchParams.get('waiting') === '1';
          // Every page asks this, so someone already in a team, who can't join another, costs one query.
          if (waitingOnly && membership) return Response.json({ invitations: [] });
          const email = await callerEmail(db, userId);
          const invitations = email ? await teamsRepo.invitesFor(db, email) : [];
          if (waitingOnly) return Response.json({ invitations });
          if (!membership) return Response.json({ team: null, email, invitations });
          const [members, invites, context] = await Promise.all([
            teamsRepo.listMembers(db, membership.teamId),
            teamsRepo.canInvite(membership.role) ? teamsRepo.listInvites(db, membership.teamId) : Promise.resolve([]),
            teamsRepo.contextOfTeam(db, membership.teamId),
          ]);
          return Response.json({
            team: { id: membership.teamId, name: membership.name, role: membership.role, sharesRecordings: membership.sharesRecordings, ...context },
            me: userId,
            email,
            invitations,
            /** Whether inviting someone emails them; without it the inviter passes the link on. */
            emailsInvites: invitesAreEmailed(getCloudflareContext<InviteEmailEnv>().env),
            members,
            invites,
          });
        }),

      /** Makes a team; the caller becomes its owner. */
      POST: async ({ request }) =>
        asCaller(async ({ userId, db }) => {
          const parsed = nameSchema.safeParse(await request.json().catch(() => null));
          if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
          const id = await teamsRepo.create(db, { userId, name: parsed.data.name });
          return Response.json({ id });
        }),

      /** Renames the team, or sets its context (what it does, its terms). Owners and admins. */
      PATCH: async ({ request }) =>
        asCaller(async ({ userId, db }) => {
          const parsed = patchSchema.safeParse(await request.json().catch(() => null));
          if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
          const { name, about, vocabulary, sharesRecordings } = parsed.data;
          const forTeam = name !== undefined || about !== undefined || vocabulary !== undefined;
          const membership = await (forTeam ? requireManager : requireMembership)(db, userId);
          if (sharesRecordings !== undefined) await teamsRepo.setSharesRecordings(db, { teamId: membership.teamId, userId, sharesRecordings });
          if (name !== undefined) await teamsRepo.rename(db, { teamId: membership.teamId, name });
          if (about !== undefined || vocabulary !== undefined) await teamsRepo.setContext(db, { teamId: membership.teamId, about, vocabulary });
          return Response.json({ ok: true });
        }),

      /** `?everyone=1` deletes the team (owners only); otherwise the caller leaves it. */
      DELETE: async ({ request }) =>
        asCaller(async ({ userId, db }) => {
          const membership = await requireMembership(db, userId);
          if (new URL(request.url).searchParams.get('everyone') === '1') {
            await teamsRepo.removeTeam(db, { teamId: membership.teamId, actorRole: membership.role });
          } else {
            await teamsRepo.depart(db, userId);
          }
          return Response.json({ ok: true });
        }),
    },
  },
});
