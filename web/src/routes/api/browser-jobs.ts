import { findFreight, FreightError } from '@/server/freight';
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getD1 } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { enqueue } from '@/server/queue';
import { BrowserJobError, decideBrowserJob, listBrowserJobs, proposeBrowserJob } from '@/server/browser-jobs';

import { getCloudflareContext } from '@/server/cloudflare-context';
import type { BrowserWorker } from '@cloudflare/puppeteer';
import type { BrowserTab } from '@/server/browser-tab';
import { openLivePage, saveNote } from '@/server/browser-handoff';

const page = { id: z.string().uuid(), index: z.number().int().min(0).max(49), url: z.string().max(300) };
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('discover'), city: z.string().max(60), state: z.string().max(2), category: z.string().max(20) }),
  z.object({ action: z.literal('tab'), operation: z.enum(['open', 'return', 'status', 'close']), ...page }),
  z.object({ action: z.literal('live'), ...page }),
  z.object({ action: z.literal('note'), ...page, text: z.string().trim().min(1).max(4000) }),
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
          if (input.action === 'discover') {
            return Response.json(await findFreight(getD1(), actor.userId, input), { headers: { 'cache-control': 'private, no-store' } });
          }
          if (input.action === 'tab') {
            const { BROWSER_TABS } = getCloudflareContext<{ BROWSER_TABS: DurableObjectNamespace<BrowserTab> }>().env;
            const key = JSON.stringify([actor.userId, input.id]);
            const tabs = BROWSER_TABS.get(BROWSER_TABS.idFromName(key));
            const result = await tabs.manage(actor.userId, { id: input.id, url: input.url, index: input.index }, input.operation);
            return Response.json(result, { status: 'error' in result ? 400 : 200, headers: {
              'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer',
            } });
          }
          if (input.action === 'live') {
            return await openLivePage(getD1(), actor.userId, input, getCloudflareContext<{ BROWSER: BrowserWorker }>().env.BROWSER);
          }
          if (input.action === 'note') {
            await saveNote(getD1(), actor.userId, input, input.text);
            return Response.json({ ok: true });
          }
          if (input.action === 'prepare') {
            return Response.json(await proposeBrowserJob(getD1(), actor.userId, null, input.urls));
          }
          await decideBrowserJob(getD1(), actor.userId, input.id, input.action, (jobId) => enqueue({ kind: 'browser-job', jobId }));
          return Response.json({ ok: true });
        } catch (error) {
          if (error instanceof BrowserJobError || error instanceof FreightError) return Response.json({ error: error.message }, { status: 400 });
          throw error;
        }
      },
    },
  },
});
