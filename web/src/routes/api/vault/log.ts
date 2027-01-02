import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import { AGENT_MAX } from '@/server/agent-tasks';
import { resolveActor } from '@/server/auth';
import { placeParam } from '@/server/place-param';
import { vaultLog } from '@/server/vault';

/** A page of the log: of the whole vault, one project, or one agent. */
export const Route = createFileRoute('/api/vault/log')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        const params = new URL(request.url).searchParams;
        const place = await placeParam(actor.userId, params.get('project'));
        if (!place) return Response.json({ error: 'not found' }, { status: 404 });
        const before = Date.parse(params.get('before') ?? '');
        return Response.json(await vaultLog(getDb(), actor.userId, { ...place, agent: params.get('agent')?.slice(0, AGENT_MAX), before: Number.isFinite(before) ? before : undefined, limit: 50 }), {
          headers: { 'cache-control': 'private, no-store' },
        });
      },
    },
  },
});
