import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import * as changesRepo from '@/db/repo/device-changes';
import { clampLimit } from '@/lib/http/clamp-limit';
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, encodeCursor, mergeChanges } from '@/lib/device-changes';
import { resolveIngestActor } from '@/server/device-auth';

// One feed of recordings and device-shared captures from every device, deletions
// included, oldest change first. The cursor is opaque: a position per table.
export const Route = createFileRoute('/api/devices/changes')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const search = new URL(request.url).searchParams;
        const limit = clampLimit(search.get('limit'), DEFAULT_LIMIT, MAX_LIMIT);
        const cursor = decodeCursor(search.get('cursor'));
        const db = getDb();
        const [sessions, captures] = await Promise.all([
          changesRepo.listRecordingChanges(db, { userId: actor.userId, deviceId: actor.deviceId, after: cursor.session, limit }),
          changesRepo.listCaptureChanges(db, { userId: actor.userId, deviceId: actor.deviceId, after: cursor.capture, limit }),
        ]);
        const page = mergeChanges({ sessions, captures, cursor, limit, now: Date.now() });
        return Response.json({ items: page.items, cursor: encodeCursor(page.cursor), more: page.more });
      },
    },
  },
});
