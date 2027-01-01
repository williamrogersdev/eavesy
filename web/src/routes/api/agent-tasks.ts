import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getDb } from '@/db/client';
import * as usersRepo from '@/db/repo/users';
import { type Actor, AgentTaskError, createTask, deleteTask, getTask, listTasks, REFS_MAX, TASK_KINDS, taskOverview, updateTask } from '@/server/agent-tasks';
import { tellSettled } from '@/server/agent-room';
import { resolveIngestActor } from '@/server/device-auth';
import { placeParam } from '@/server/place-param';
import { flushOutboxEvent, webhookEnv } from '@/server/webhooks';

const id = z.string().min(1).max(64);
/** Library items to attach. The server checks they are the person's own. */
const refs = z.array(id).max(REFS_MAX).optional();
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), kind: z.enum(TASK_KINDS).optional(), replaces: z.string().max(64).optional(), title: z.string(), brief: z.string(), forAgent: z.string().optional(), project: z.string().min(1).max(64).optional(), refs }),
  z.object({ action: z.enum(['note', 'release', 'cancel', 'reopen', 'answer']), id, text: z.string().optional(), holder: z.string().optional(), refs }),
  z.object({ action: z.literal('delete'), id }),
]);

const NO_STORE = { 'cache-control': 'private, no-store' };
const failed = (error: unknown) => {
  if (error instanceof AgentTaskError) return Response.json({ error: error.message }, { status: error.status });
  throw error;
};

/** The person's side of shared tasks: what their agents are doing, and the last word on it. Agents use the MCP server. */
export const Route = createFileRoute('/api/agent-tasks')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const actor = await resolveIngestActor(request).catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        const query = new URL(request.url).searchParams;
        if (query.get('view') === 'overview') return Response.json(await taskOverview(getDb(), actor.userId), { headers: NO_STORE });
        const task = query.get('id');
        const before = query.has('before') ? Number(query.get('before')) : undefined;
        if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) return Response.json({ error: 'invalid_request' }, { status: 400 });
        const place = await placeParam(actor.userId, query.get('project'));
        if (!place) return Response.json({ error: 'not found' }, { status: 404 });
        try {
          const body = task
            ? await getTask(getDb(), actor.userId, task, { before })
            : await listTasks(getDb(), actor.userId, { ...place, kind: query.get('kind') ?? undefined, status: query.get('status') ?? undefined, limit: 50 });
          return Response.json(body, { headers: NO_STORE });
        } catch (error) {
          return failed(error);
        }
      },
      POST: async ({ request }) => {
        const actor = await resolveIngestActor(request).catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        // The Mac app signs in with its own token, which no other site can send.
        const device = !!actor.deviceId;
        if (
          (!device && request.headers.get('origin') !== new URL(request.url).origin) ||
          request.headers.get('content-type')?.split(';')[0] !== 'application/json'
        ) {
          return Response.json({ error: 'forbidden' }, { status: 403 });
        }
        const parsed = input.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
        // It adds to tickets. Ending or clearing one, or deciding something, is done on the website.
        const adds = parsed.data.action === 'note' || (parsed.data.action === 'create' && !parsed.data.replaces && (parsed.data.kind ?? 'work') === 'work');
        if (device && !adds) return Response.json({ error: 'forbidden' }, { status: 403 });
        const db = getDb();
        const user = actor.user ?? (await usersRepo.getById(db, actor.userId));
        const person: Actor = { kind: 'person', name: user?.displayName?.trim().slice(0, 60) || 'You' };
        const change = parsed.data;
        const events = { notify: (event: Parameters<typeof flushOutboxEvent>[1]) => flushOutboxEvent(webhookEnv(), event) };
        try {
          if (change.action === 'delete') {
            await deleteTask(db, actor.userId, change.id);
            return Response.json({ ok: true });
          }
          if (change.action === 'create') {
            const { project, ...task } = change;
            const place = await placeParam(actor.userId, project);
            if (!place) return Response.json({ error: 'That project is no longer there.' }, { status: 404 });
            // What a person writes as a decision is their own words.
            const said = task.kind === 'decision' ? { words: task.brief } : undefined;
            const made = await createTask(db, actor.userId, person, { ...task, said, folderId: place.folderId ?? undefined }, events);
            if (task.replaces) await tellSettled(db, actor.userId, { person: person.name }, made.id);
            return Response.json(made, { status: 201 });
          }
          const changed = await updateTask(db, actor.userId, person, change.id, change, events);
          if (change.action === 'answer') await tellSettled(db, actor.userId, { person: person.name }, change.id);
          return Response.json(changed);
        } catch (error) {
          return failed(error);
        }
      },
    },
  },
});
