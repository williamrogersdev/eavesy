import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getDb } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { disconnectComputer, leaveWithKey, listComputers } from '@/server/computers';

const target = z.object({ id: z.string().min(1).max(100) });

/** The user's computers, for the web. DELETE disconnects one: named by the person, or by its own key from `connect.sh --remove`. */
export const Route = createFileRoute('/api/computers/')({
  server: {
    handlers: {
      GET: async () => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        return Response.json(await listComputers(getDb(), actor.userId), { headers: { 'cache-control': 'private, no-store' } });
      },
      DELETE: async ({ request }) => {
        const key = /^Bearer (nt_[0-9a-f]{64})$/.exec(request.headers.get('authorization') ?? '')?.[1];
        if (key) return Response.json({ ok: await leaveWithKey(getDb(), key) });
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        if (request.headers.get('origin') !== new URL(request.url).origin) return Response.json({ error: 'forbidden' }, { status: 403 });
        const parsed = target.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
        return Response.json({ ok: await disconnectComputer(getDb(), actor.userId, parsed.data.id) });
      },
    },
  },
});
