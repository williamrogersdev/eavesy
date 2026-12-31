import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import * as people from '@/db/repo/project-people';
import { asCaller } from '@/server/team-api';

const input = z.object({ userId: z.string().min(1).max(100), role: z.enum(['view', 'work', 'manage']).nullable() });

const FAILED: Record<Exclude<people.PeopleResult, 'ok'>, [number, string]> = {
  not_found: [404, 'That project is no longer there.'],
  forbidden: [403, 'Only people who manage this project can change who is in it.'],
  no_team: [409, 'Join or start a team to add people to projects.'],
  not_in_team: [409, 'That person is not in your team. Invite them on the Team page first.'],
  owner: [409, 'The project belongs to this person, so they always manage it.'],
};

/** Who is in a project. Signed-in people only: an agent or a device never gives anyone access. */
export const Route = createFileRoute('/api/projects/$id/people')({
  server: {
    handlers: {
      GET: async ({ params }) =>
        asCaller(async ({ userId, db }) => {
          const found = await people.list(db, { folderId: params.id, userId });
          if (!found) return Response.json({ error: 'not_found', message: FAILED.not_found[1] }, { status: 404 });
          return Response.json({ ...found, me: userId }, { headers: { 'cache-control': 'private, no-store' } });
        }),

      PUT: async ({ request, params }) =>
        asCaller(async ({ userId, db }) => {
          if (request.headers.get('origin') !== new URL(request.url).origin) return Response.json({ error: 'forbidden' }, { status: 403 });
          const parsed = input.safeParse(await request.json().catch(() => null));
          if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
          const result = await people.set(db, { folderId: params.id, actorId: userId, ...parsed.data });
          if (result === 'ok') return Response.json({ ok: true });
          const [status, message] = FAILED[result];
          return Response.json({ error: result, message }, { status });
        }),
    },
  },
});
