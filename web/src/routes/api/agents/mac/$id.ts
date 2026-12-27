import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getDb } from '@/db/client';
import { resolveIngestActor } from '@/server/device-auth';
import { TOO_LARGE, readCapped } from '@/server/agent-reply';
import { finishRequest, RESULT_MAX_BYTES } from '@/server/mac-requests';

const outcome = z.discriminatedUnion('status', [
  z.object({ status: z.literal('done'), result: z.record(z.string(), z.unknown()).optional() }),
  z.object({ status: z.literal('failed'), error: z.string().max(2000).optional() }),
]);

function json(text: string | null): unknown {
  try { return JSON.parse(text ?? ''); }
  catch { return null; }
}

/** The Mac that took a request says how it went. */
export const Route = createFileRoute('/api/agents/mac/$id')({ server: { handlers: {
  POST: async ({ request, params }) => {
    const actor = await resolveIngestActor(request).catch(() => null);
    if (!actor?.deviceId) return Response.json({ error: 'Connect this Mac to your Eavesy account first.' }, { status: 401 });
    const body = await readCapped(request, RESULT_MAX_BYTES);
    if (body === TOO_LARGE) return Response.json({ error: 'That answer is too large.' }, { status: 413 });
    const parsed = outcome.safeParse(json(body));
    if (!parsed.success) return Response.json({ error: 'status must be done or failed' }, { status: 400 });
    const done = await finishRequest(getDb(), actor.userId, actor.deviceId, params.id, parsed.data);
    if (!done) return Response.json({ error: 'That agent stopped waiting.' }, { status: 409 });
    return Response.json({ ok: true });
  },
} } });
