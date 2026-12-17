import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getD1 } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { computer, type ComputerEnv } from '@/server/cloud-computer';
import { consumeRateLimit, refundRateLimit, type RateLimitPolicy } from '@/server/rate-limit-store';
import { officeApps, officeKeys, type ComputerView } from '@/lib/cloud-computer';

const id = z.string().uuid();
const requestSchema = z.union([
  z.object({ op: z.literal('current') }),
  z.object({ op: z.literal('plan'), source: z.union([
    z.object({ urls: z.array(z.string().max(300)).min(1).max(50) }).strict(),
    z.object({ city: z.string().max(60), state: z.string().length(2), category: z.enum(['food', 'materials', 'agriculture', 'pallet']) }).strict(),
  ]) }),
  z.object({ op: z.literal('propose'), app: z.enum(officeApps), content: z.string().max(60000),
    steps: z.array(z.string().max(60000)).min(1).max(24).optional() }),
  z.object({ id, op: z.enum(['run', 'takeover', 'recover', 'research', 'pause', 'resume', 'start', 'sleep', 'save', 'frame', 'discard', 'download']) }),
  z.object({ id, op: z.literal('continue'), recoveryId: id }),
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
    const env = getCloudflareContext<ComputerEnv>().env;
    const owner = actor.userId;
    const reservations: RateLimitPolicy[] = [];
    const refund = () => Promise.all(reservations.map(policy => refundRateLimit(getD1(), policy, chargedAt)));
    try {
      const policies: RateLimitPolicy[] = [];
      if (input.op === 'research') {
        // Derive the batch charge from the immutable reviewed job, never
        // from a client-supplied count or replacement list.
        const current = await computer(env, owner, { op: 'current' });
        if (!current.ok) return Response.json({ error: 'Desktop unavailable.' }, { status: 503 });
        const draft = await current.json<ComputerView | null>();
        if (!draft?.research || draft.id !== input.id || draft.state !== 'review') {
          return Response.json({ error: 'Research request changed. Refresh before approving.' }, { status: 409 });
        }
        const { source } = draft.research;
        policies.push('urls' in source
          ? { key: 'browser-runs:' + owner, units: Math.ceil(source.urls.length / 8), windowSec: 86400, limit: 10, failMode: 'closed' }
          : { key: 'freight:' + owner, limit: 20, windowSec: 3600, failMode: 'closed' });
      }
      const proposal = input.op === 'propose' || input.op === 'plan';
      if (proposal || input.op === 'run' || input.op === 'start' || input.op === 'research') {
        policies.push(proposal
          ? { key: 'computer-propose:' + owner, windowSec: 3600, limit: 12, failMode: 'closed' }
          : { key: 'computer-start:' + owner, windowSec: 86400, limit: 4, failMode: 'closed' });
      }
      for (const policy of policies) {
        const rate = await consumeRateLimit(getD1(), policy, chargedAt);
        if (!rate.allowed) {
          await refund();
          const message = policy.key.startsWith('computer-start:') ? 'Daily start limit reached.' :
            policy.key.startsWith('browser-runs:') ? 'Daily browser limit reached.' : 'Hourly limit reached. Try later.';
          return Response.json({ error: message }, { status: 429 });
        }
        reservations.push(policy);
      }
      const response = await computer(env, owner, proposal ? { ...input, connection: null } : input);
      // Only explicit refusals prove the command was never accepted.
      if (response.status === 400 || response.status === 409) await refund();
      const headers = new Headers(Object.fromEntries(response.headers.entries()));
      headers.set('cache-control', 'private, no-store');
      headers.set('x-content-type-options', 'nosniff');
      return new Response(await response.arrayBuffer(), { headers, status: response.status });
    } catch {
      return Response.json({ error: 'Computer unavailable. Refresh before retrying an action.' }, { status: 503 });
    }
  } } },
});
