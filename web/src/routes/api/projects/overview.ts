import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { projectOverview } from '@/server/project-overview';

/** What is going on in each project, for the list of them. */
export const Route = createFileRoute('/api/projects/overview')({
  server: {
    handlers: {
      GET: async () => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        return Response.json({ places: await projectOverview(getDb(), actor.userId) }, { headers: { 'cache-control': 'private, no-store' } });
      },
    },
  },
});
