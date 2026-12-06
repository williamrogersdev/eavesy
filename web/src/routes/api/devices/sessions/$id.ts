import { createFileRoute } from '@tanstack/react-router';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { meetings } from '@/db/schema';
import * as activityRepo from '@/db/repo/activity';
import * as meetingsRepo from '@/db/repo/meetings';
import { resolveIngestActor } from '@/server/device-auth';
import { publishSync } from '@/server/drops-hub';
import { reportError } from '@/server/observability';

/** A recording the cloud is done with. One still being made is cancelled with DELETE /api/sessions/:id instead. */
const FINISHED = new Set(['complete', 'failed']);

// A finished recording deleted from a phone or Mac: a soft delete, the way a
// delete on the web is, so every device drops it through the change feed. Any
// device of the account may delete any of its recordings, as with captures.
export const Route = createFileRoute('/api/devices/sessions/$id')({
  server: {
    handlers: {
      DELETE: async ({ request, params }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const db = getDb();
        const [meeting] = await db
          .select({ id: meetings.id, status: meetings.status, deletedAt: meetings.deletedAt })
          .from(meetings)
          .where(and(eq(meetings.id, params.id), eq(meetings.userId, actor.userId)))
          .limit(1);
        if (!meeting) return Response.json({ error: 'not_found' }, { status: 404 });
        // Already deleted, here or elsewhere: gone either way, so a retry from a device's queue succeeds.
        if (meeting.deletedAt !== null) return Response.json({ ok: true });
        if (!FINISHED.has(meeting.status)) return Response.json({ error: 'not_finished' }, { status: 409 });
        if (await meetingsRepo.softDelete(db, { meetingId: meeting.id, userId: actor.userId, onlyLive: true })) {
          // The delete is committed: a failure past here must not answer 500, or the
          // device's retry finds it deleted and nothing is logged or announced.
          try {
            await activityRepo.log(db, { userId: actor.userId, eventType: 'meeting.delete', meetingId: meeting.id });
          } catch (error) {
            reportError('[devices/sessions] activity log', error, { userId: actor.userId, meetingId: meeting.id });
          }
          try {
            await publishSync(actor.userId, actor.deviceId);
          } catch (error) {
            reportError('[devices/sessions] publish sync', error, { userId: actor.userId, meetingId: meeting.id });
          }
        }
        return Response.json({ ok: true });
      },
    },
  },
});
