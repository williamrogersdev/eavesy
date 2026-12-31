import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { AgentTaskError } from '@/server/agent-tasks';
import { placeParam } from '@/server/place-param';
import { openVault, VaultError } from '@/server/vault';

/** The vault as the person sees it: the same view agents get from open_vault. */
export const Route = createFileRoute('/api/vault/')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        const params = new URL(request.url).searchParams;
        const place = await placeParam(actor.userId, params.get('project'));
        if (!place) return Response.json({ error: 'not found' }, { status: 404 });
        try {
          return Response.json(await openVault(getDb(), actor.userId, { ...place, query: params.get('q') ?? undefined }), { headers: { 'cache-control': 'private, no-store' } });
        } catch (error) {
          if (error instanceof VaultError || error instanceof AgentTaskError) return Response.json({ error: error.message }, { status: error.status });
          throw error;
        }
      },
    },
  },
});
