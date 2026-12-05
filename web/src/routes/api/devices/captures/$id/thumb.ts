import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import * as capturesRepo from '@/db/repo/captures';
import { readCappedBody } from '@/lib/http/cap-body';
import { resolveIngestActor } from '@/server/device-auth';
import { captureThumbKey, deleteObject, putObject } from '@/server/r2';
import { guardUserQuota, refundUserQuota } from '@/server/rate-limit';

const MAX_THUMB_BYTES = 256 * 1024;

// The small JPEG a device cut for one of its pictures (there is no image resizing
// on the server). Stored beside the original and read back with `?thumb=1`.
// Idempotent: the same key is written again. The row's `updated_at` moves so the
// change feed gives it out again with `hasThumb`, but nobody is woken for it:
// the other devices pick it up on their next read.
export const Route = createFileRoute('/api/devices/captures/$id/thumb')({
  server: {
    handlers: {
      PUT: async ({ request, params }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'image/jpeg') {
          return Response.json({ error: `unsupported media type: ${contentType || 'unknown'}` }, { status: 415 });
        }
        const bytes = Number(request.headers.get('content-length') ?? '');
        if (!Number.isFinite(bytes) || bytes <= 0) return Response.json({ error: 'empty or unsized upload' }, { status: 411 });
        if (bytes > MAX_THUMB_BYTES) {
          return Response.json({ error: `thumbnail too large (${MAX_THUMB_BYTES / 1024} KB max)` }, { status: 413 });
        }
        if (!request.body) return Response.json({ error: 'empty upload' }, { status: 400 });

        const db = getDb();
        const capture = await capturesRepo.get(db, { captureId: params.id, userId: actor.userId });
        if (!capture || capture.kind !== 'image') return Response.json({ error: 'not found' }, { status: 404 });

        // Counted like the upload it belongs to: each one is a write and a row every device reads again.
        const chargedAt = Date.now();
        const overQuota = await guardUserQuota(actor.userId, 'capture-sync', chargedAt);
        if (overQuota) return overQuota;

        const body = await readCappedBody(request.body, bytes);
        if (!body || body.byteLength !== bytes) {
          await refundUserQuota(actor.userId, 'capture-sync', chargedAt);
          return Response.json({ error: 'upload interrupted' }, { status: 400 });
        }

        const thumbR2Key = captureThumbKey(capture.r2Key);
        await putObject(thumbR2Key, body, 'image/jpeg');
        if (!(await capturesRepo.setThumb(db, { captureId: capture.id, userId: actor.userId, thumbR2Key }))) {
          // Deleted while the thumbnail was coming in: nothing points at it.
          await deleteObject(thumbR2Key).catch((cause: unknown) => console.warn('[device-captures] orphan cleanup failed', thumbR2Key, cause));
          await refundUserQuota(actor.userId, 'capture-sync', chargedAt);
          return Response.json({ error: 'not found' }, { status: 404 });
        }
        return Response.json({ ok: true });
      },
    },
  },
});
