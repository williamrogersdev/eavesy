import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getD1 } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { computer, type ComputerEnv } from '@/server/cloud-computer';
import { consumeRateLimit, refundRateLimit } from '@/server/rate-limit-store';
import { officeKeys } from '@/lib/cloud-computer';

const id = z.string().uuid();
const requestSchema = z.union([
  z.object({ op: z.literal('current') }),
  z.object({ op: z.literal('propose'), app: z.enum(['calc', 'writer']), content: z.string().max(60000) }),
  z.object({ id, op: z.enum(['start', 'sleep', 'save', 'frame', 'discard', 'download']) }),
  z.object({ id, op: z.literal('click'), x: z.number().int().min(0).max(1279), y: z.number().int().min(0).max(799) }),
  z.object({ id, op: z.literal('key'), key: z.enum(officeKeys) }),
  z.object({ id, op: z.literal('type'), text: z.string().min(1).max(500).refine(text => !/[\p{Cc}\p{Bidi_Control}]/u.test(text)) }),
]);

export const Route = createFileRoute('/api/computer')({
  server: { handlers: { POST: async ({ request }) => {
    const actor = await resolveActor().catch(() => null);
    if (!actor) return new Response(null, { status: 401 });
    if (request.headers.get('origin') !== new URL(request.url).origin ||
        request.headers.get('content-type')?.split(';')[0] !== 'application/json') return new Response(null, { status: 403 });
    const parsed = requestSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: 'Check the document or input.' }, { status: 400 });
    const input = parsed.data;
    const chargedAt = Date.now();
    const policy = { key: 'computer-' + input.op + ':' + actor.userId, windowSec: input.op === 'start' ? 86400 : 3600 };
    if (input.op === 'start' || input.op === 'propose') {
      const start = input.op === 'start';
      const rate = await consumeRateLimit(getD1(), {
        ...policy, limit: start ? 4 : 12, failMode: 'closed',
      }, chargedAt);
      if (!rate.allowed) return Response.json({ error: start ? 'Daily start limit reached.' : 'Try again later.' }, { status: 429 });
    }
    try {
      const response = await computer(getCloudflareContext<ComputerEnv>().env, actor.userId,
        input.op === 'propose' ? { ...input, connection: null } : input);
      // Only these explicit refusals prove the command was never accepted.
      // A dropped response may still have scheduled the machine.
      if ((input.op === 'start' || input.op === 'propose') && (response.status === 400 || response.status === 409)) {
        await refundRateLimit(getD1(), policy, chargedAt);
      }
      const headers = new Headers(Object.fromEntries(response.headers.entries()));
      headers.set('cache-control', 'private, no-store');
      headers.set('x-content-type-options', 'nosniff');
      return new Response(await response.arrayBuffer(), { headers, status: response.status });
    } catch {
      return Response.json({ error: 'Computer unavailable. Refresh before retrying an action.' }, { status: 503 });
    }
  } } },
});
