import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import * as activityRepo from '@/db/repo/activity';
import { z } from 'zod';
import * as capturesRepo from '@/db/repo/captures';
import * as projectsRepo from '@/db/repo/projects';
import { resolveActor } from '@/server/auth';
import { deleteObject, mediaProxyUrl } from '@/server/r2';

/** What the capture page may change: the title, and the project it is filed under (null: none). */
const patchSchema = z
  .object({ title: z.string().trim().min(1).max(200).optional(), folderId: z.string().min(1).nullable().optional() })
  .refine((body) => body.title !== undefined || body.folderId !== undefined);

export const Route = createFileRoute('/api/captures/$id')({
  server: {
    handlers: {
      GET: async ({ params }) => {
        const { id } = params;
        let actor;
        try {
          actor = await resolveActor();
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const capture = await capturesRepo.get(getDb(), { captureId: id, userId: actor.userId });
        if (!capture) return Response.json({ error: 'not found' }, { status: 404 });
        // Only what the capture page shows; never the R2 key, device or client ids.
        return Response.json({
          id: capture.id,
          kind: capture.kind,
          captureMode: capture.captureMode,
          title: capture.title,
          url: mediaProxyUrl(capture.r2Key),
          contentType: capture.contentType,
          bytes: capture.bytes,
          durationSec: capture.durationSec,
          width: capture.width,
          height: capture.height,
          transcript: capture.transcript,
          transcriptStatus: capture.transcriptStatus,
          transcriptError: capture.transcriptError,
          appName: capture.appName,
          bundleId: capture.bundleId,
          windowTitle: capture.windowTitle,
          pageUrl: capture.pageUrl,
          selectedText: capture.selectedText,
          axText: capture.axText,
          userNote: capture.userNote,
          contextMd: capture.contextMd,
          source: capture.source,
          folderId: capture.folderId,
          createdAt: capture.createdAt,
        });
      },

      PATCH: async ({ params, request }) => {
        const { id } = params;
        let actor;
        try {
          actor = await resolveActor();
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const parsed = patchSchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
        const { title, folderId } = parsed.data;
        const db = getDb();
        const capture = await capturesRepo.get(db, { captureId: id, userId: actor.userId });
        if (!capture) return Response.json({ error: 'not found' }, { status: 404 });
        // A project the user can't see is refused, not silently dropped.
        if (folderId && !(await projectsRepo.canUseProject(db, actor.userId, folderId))) {
          return Response.json({ error: 'project_not_found' }, { status: 404 });
        }
        if (folderId !== undefined) await capturesRepo.setProject(db, { captureId: id, userId: actor.userId, folderId });
        if (title !== undefined) await capturesRepo.rename(db, { captureId: id, userId: actor.userId, title });
        return Response.json({ ok: true, title: title ?? capture.title, folderId: folderId === undefined ? capture.folderId : folderId });
      },

      DELETE: async ({ params }) => {
        const { id } = params;
        let actor;
        try {
          actor = await resolveActor();
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }

        const db = getDb();
        const capture = await capturesRepo.get(db, { captureId: id, userId: actor.userId });
        if (!capture) return Response.json({ error: 'not found' }, { status: 404 });

        await capturesRepo.softDelete(db, { captureId: id, userId: actor.userId });
        try {
          await deleteObject(capture.r2Key);
        } catch (err) {
          console.warn('[captures] R2 delete failed', capture.r2Key, err);
        }
        await activityRepo.log(db, { userId: actor.userId, eventType: 'capture.delete' });

        return Response.json({ ok: true });
      },
    },
  },
});
