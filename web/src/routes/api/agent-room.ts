import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getDb } from '@/db/client';
import * as usersRepo from '@/db/repo/users';
import { deleteMessage, room, sendMessage } from '@/server/agent-room';
import { AgentTaskError } from '@/server/agent-tasks';
import { resolveActor } from '@/server/auth';
import { placeParam } from '@/server/place-param';
import { rateLimit } from '@/server/rate-limit';

const id = z.number().int().positive();
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('send'), text: z.string(), to: z.string().optional(), replyTo: id.optional(), project: z.string().min(1).max(64).optional() }),
  z.object({ action: z.literal('delete'), id }),
]);

/** The person's side of agent-room.ts: who is at work, what they say to each other, and a way to join in. */
export const Route = createFileRoute('/api/agent-room')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        const place = await placeParam(actor.userId, new URL(request.url).searchParams.get('project'));
        if (!place) return Response.json({ error: 'not found' }, { status: 404 });
        return Response.json(await room(getDb(), actor.userId, place), { headers: { 'cache-control': 'private, no-store' } });
      },
      POST: async ({ request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        if (
          request.headers.get('origin') !== new URL(request.url).origin ||
          request.headers.get('content-type')?.split(';')[0] !== 'application/json'
        ) {
          return Response.json({ error: 'forbidden' }, { status: 403 });
        }
        const parsed = input.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
        const db = getDb();
        if (parsed.data.action === 'delete') {
          await deleteMessage(db, actor.userId, parsed.data.id);
          return Response.json({ ok: true });
        }
        const { project, ...message } = parsed.data;
        const place = await placeParam(actor.userId, project);
        if (!place) return Response.json({ error: 'That project is no longer there.' }, { status: 404 });
        const user = actor.user ?? (await usersRepo.getById(db, actor.userId));
        const admit = async () => {
          const limited = await rateLimit({ key: `web-message:${actor.userId}`, limit: 120, windowSec: 3600, failMode: 'closed' });
          if (!limited.allowed) throw new AgentTaskError(`You have sent too many messages. Try again in ${Math.ceil(limited.retryAfterSec / 60)} minutes.`, 429);
        };
        try {
          return Response.json(await sendMessage(db, actor.userId, { person: user?.displayName?.trim() || 'You', ...place }, { ...message, admit }), { status: 201 });
        } catch (error) {
          if (error instanceof AgentTaskError) return Response.json({ error: error.message }, { status: error.status });
          throw error;
        }
      },
    },
  },
});
