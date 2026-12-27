import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import { resolveIngestActor } from '@/server/device-auth';
import { z } from 'zod';
import { endedJobs, joinLink, leaveLink, takeRequests } from '@/server/mac-requests';

const notPaired = () => Response.json({ error: 'Connect this Mac to your Eavesy account first.' }, { status: 401 });

/** An older Mac sends no body: it only answers checks. */
const poll = z.object({ apps: z.boolean(), jobs: z.array(z.uuid()).max(64) });

/**
 * The Mac's end of the Mac link. A Mac with cloud access on asks here for what
 * agents requested over the remote MCP (POST), naming the app tasks it has from
 * them so it learns which to end, and says when cloud access was turned off
 * (DELETE). Device tokens only.
 */
export const Route = createFileRoute('/api/agents/mac')({ server: { handlers: {
  POST: async ({ request }) => {
    const actor = await resolveIngestActor(request).catch(() => null);
    if (!actor?.deviceId) return notPaired();
    const { apps, jobs } = poll.safeParse(await request.json().catch(() => null)).data ?? { apps: false, jobs: [] };
    const db = getDb();
    await joinLink(db, actor.userId, actor.deviceId, apps);
    const ended = await endedJobs(db, actor.userId, actor.deviceId, jobs);
    return Response.json({ requests: await takeRequests(db, actor.userId, actor.deviceId, apps), ended });
  },
  DELETE: async ({ request }) => {
    const actor = await resolveIngestActor(request).catch(() => null);
    if (!actor?.deviceId) return notPaired();
    await leaveLink(getDb(), actor.userId, actor.deviceId);
    return Response.json({ ok: true });
  },
} } });
