import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getDb } from '@/db/client';
import { resolveIngestActor } from '@/server/device-auth';
import { finishRequest } from '@/server/mac-requests';

const outcome = z.object({ status: z.enum(['done', 'failed']) });

/** The Mac that took a request says how it went. */
export const Route = createFileRoute('/api/agents/mac/$id')({ server: { handlers: {
  POST: async ({ request, params }) => {
    const actor = await resolveIngestActor(request).catch(() => null);
    if (!actor?.deviceId) return Response.json({ error: 'Connect this Mac to your Eavesy account first.' }, { status: 401 });
    const parsed = outcome.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: 'status must be done or failed' }, { status: 400 });
    const done = await finishRequest(getDb(), actor.userId, actor.deviceId, params.id, parsed.data.status);
    if (!done) return Response.json({ error: 'That agent stopped waiting.' }, { status: 409 });
    return Response.json({ ok: true });
  },
} } });
