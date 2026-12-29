import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getD1 } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { candidates, clients, safeFact, sections } from '@/lib/memory-vault';
import { configure, dashboard, propose, reviewSources } from '@/server/memory-vault';

const identity = { id: z.string().uuid(), updated: z.number().int().positive() };
const topic = z.string().trim().min(2).max(100).refine(safeFact);
const action = z.discriminatedUnion('op', [
  z.object({ op: z.literal('nightly'), enabled: z.boolean() }),
  z.object({ op: z.literal('review') }),
  z.object({
    op: z.literal('import'),
    client: z.enum(clients),
    topic,
    text: z.string().min(2).max(50000),
    single: z.boolean(),
  }),
  z.object({ op: z.literal('forget'), ...identity }),
  z.object({
    op: z.literal('save'),
    ...identity,
    topic,
    section: z.enum(sections),
    body: z.string().trim().min(2).max(600).refine(safeFact),
    state: z.enum(['private', 'shared']),
  }),
]);
async function handle(request: Request) {
  const actor = await resolveActor().catch(() => null);
  if (!actor || actor.isAnonymous) return Response.json(null, { status: 401 });
  const user = actor.userId;
  const db = getD1();
  if (request.method === 'GET') {
    const params = new URL(request.url).searchParams;
    const card = params.get('card') ?? '';
    const note = params.get('note') ?? '';
    if (card.length > 100 || note.length > 100) return Response.json(null, { status: 400 });
    return Response.json(await dashboard(db, user, card, note), {
      headers: { 'cache-control': 'private, no-store' },
    });
  }
  const origin = request.headers.get('origin');
  if (
    (origin && origin !== new URL(request.url).origin) ||
    request.headers.get('content-type')?.split(';')[0] !== 'application/json'
  )
    return Response.json(null, { status: 403 });
  const parsed = action.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return Response.json({ error: 'Check the fields and leave out sensitive information.' }, { status: 400 });
  const a = parsed.data;
  if (a.op === 'review') return Response.json(await reviewSources(db, user));
  if (a.op === 'nightly') {
    await configure(db, user, a.enabled);
    return Response.json({ ok: true });
  }
  if (a.op === 'import') {
    if (a.single && a.text.trim().length > 600)
      return Response.json({ error: 'Shorten this handoff to 600 characters.' }, { status: 400 });
    const lines = a.single ? [a.text.trim()] : candidates(a.text);
    const added = await propose(db, user, { topic: a.topic, source: a.client + ' · manual import' }, lines);
    return Response.json({ added });
  }
  const now = Math.max(Date.now(), a.updated + 1);
  // Keep only a digest for dismissed statements so the next scan cannot recreate them.
  const args = a.op === 'forget' ? [] : [a.state, a.topic, a.section, a.body];
  const result = await db
    .prepare(
      (a.op === 'forget'
        ? "update memory_cards set state='dismissed',topic='',body='',source='',section='',capture=null,meeting=null,updated=?"
        : 'update memory_cards set state=?,topic=?,section=?,body=?,updated=?') +
        " where id=? and user_id=? and updated=? and state!='dismissed'",
    )
    .bind(...args, now, a.id, user, a.updated)
    .run();
  if (!result.meta.changes)
    return Response.json(
      { error: 'Memory changed or unavailable. Refresh before editing.' },
      { status: 409 },
    );
  return Response.json({ ok: true });
}
export const Route = createFileRoute('/api/memory')({
  server: { handlers: { GET: ({ request }) => handle(request), POST: ({ request }) => handle(request) } },
});
