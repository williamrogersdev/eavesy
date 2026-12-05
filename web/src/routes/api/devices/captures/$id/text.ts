import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import * as capturesRepo from '@/db/repo/captures';
import { readCappedBody } from '@/lib/http/cap-body';
import { resolveIngestActor } from '@/server/device-auth';
import { publishSync } from '@/server/drops-hub';
import { guardUserQuota, refundUserQuota } from '@/server/rate-limit';

const MAX_TEXT_BYTES = 64 * 1024;

// The text a device recognized in one of its pictures, kept as the picture's
// transcript so the Mac and the site can search it. Last write wins; the same
// text again changes nothing. Not embedded: only meetings and dictations are.
export const Route = createFileRoute('/api/devices/captures/$id/text')({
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
        if (contentType !== 'text/plain') {
          return Response.json({ error: `unsupported media type: ${contentType || 'unknown'}` }, { status: 415 });
        }
        const bytes = Number(request.headers.get('content-length') ?? '');
        if (!Number.isFinite(bytes) || bytes <= 0) return Response.json({ error: 'empty or unsized upload' }, { status: 411 });
        if (bytes > MAX_TEXT_BYTES) {
          return Response.json({ error: `text too large (${MAX_TEXT_BYTES / 1024} KB max)` }, { status: 413 });
        }
        if (!request.body) return Response.json({ error: 'empty upload' }, { status: 400 });

        const db = getDb();
        const capture = await capturesRepo.get(db, { captureId: params.id, userId: actor.userId });
        if (!capture || capture.kind !== 'image') return Response.json({ error: 'not found' }, { status: 404 });

        const body = await readCappedBody(request.body, bytes);
        if (!body || body.byteLength !== bytes) return Response.json({ error: 'upload interrupted' }, { status: 400 });
        const text = new TextDecoder().decode(body);
        // A retry whose reply was lost: nothing to store or announce.
        if (capture.transcript === text) return Response.json({ id: capture.id, updatedAt: capture.updatedAt, unchanged: true });

        // Counted like the upload it belongs to; a repeat of the same text above costs nothing.
        const chargedAt = Date.now();
        const overQuota = await guardUserQuota(actor.userId, 'capture-sync', chargedAt);
        if (overQuota) return overQuota;
        const updatedAt = await capturesRepo.setImageText(db, { captureId: capture.id, userId: actor.userId, text });
        if (updatedAt === null) {
          await refundUserQuota(actor.userId, 'capture-sync', chargedAt);
          return Response.json({ error: 'not found' }, { status: 404 });
        }
        await publishSync(actor.userId, actor.deviceId);
        return Response.json({ id: capture.id, updatedAt });
      },
    },
  },
});
