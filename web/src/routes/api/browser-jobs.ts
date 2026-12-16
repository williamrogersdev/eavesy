import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getD1 } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { enqueue } from '@/server/queue';
import { BrowserJobError, decideBrowserJob, listBrowserJobs, proposeBrowserJob } from '@/server/browser-jobs';

const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('prepare'), urls: z.array(z.string().max(300)).min(1).max(50) }),
  z.object({ action: z.enum(['approve', 'pause', 'resume', 'stop', 'delete']), id: z.string().uuid() }),
]);

export const Route = createFileRoute('/api/browser-jobs')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return new Response(null, { status: 401 });
        const id = new URL(request.url).searchParams.get('id');
        if (id !== null && !z.string().uuid().safeParse(id).success) return new Response(null, { status: 400 });
        return Response.json(await listBrowserJobs(getD1(), actor.userId, id ?? undefined), { headers: { 'cache-control': 'private, no-store' } });
      },
      POST: async ({ request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return new Response(null, { status: 401 });
        if (request.headers.get('origin') !== new URL(request.url).origin ||
            request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
          return new Response(null, { status: 403 });
        }
        const parsed = action.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return Response.json({ error: 'Check the addresses and try again.' }, { status: 400 });
        const input = parsed.data;
        try {
          if (input.action === 'prepare') {
            return Response.json(await proposeBrowserJob(getD1(), actor.userId, null, input.urls));
          }
          await decideBrowserJob(getD1(), actor.userId, input.id, input.action, (jobId) => enqueue({ kind: 'browser-job', jobId }));
          return Response.json({ ok: true });
        } catch (error) {
          if (error instanceof BrowserJobError) return Response.json({ error: error.message }, { status: 400 });
          throw error;
        }
      },
    },
  },
});
