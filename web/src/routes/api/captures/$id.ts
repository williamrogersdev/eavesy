import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import * as activityRepo from '@/db/repo/activity';
import { z } from 'zod';
import * as capturesRepo from '@/db/repo/captures';
import * as projectsRepo from '@/db/repo/projects';
import { resolveActor } from '@/server/auth';
import { deleteObject, mediaProxyUrl } from '@/server/r2';
import { projectAccess, readableCaptures, teammateNames, VIEW_ONLY } from '@/server/project-sharing';
import { mayChange, noteFiled, noteReaders } from '@/server/vault';
import { agentMemories, captures } from '@/db/schema';
import { and, eq } from 'drizzle-orm';
import { editNote, NOTE_MAX_BYTES } from '@/server/captures/edit-note';

/**
 * What the capture page may change: the title, the project it is filed under
 * (null: none), and a note's own text. `ifUpdatedAt` is the change time the
 * editor opened the note at, so an edit made elsewhere since is not overwritten.
 */
const patchSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    folderId: z.string().min(1).nullable().optional(),
    text: z.string().max(NOTE_MAX_BYTES).refine((text) => text.trim().length > 0).optional(),
    /** Whether the project's other people read this note. */
    shared: z.boolean().optional(),
    ifUpdatedAt: z.number().int().nonnegative().optional(),
  })
  .refine((body) => body.title !== undefined || body.folderId !== undefined || body.text !== undefined || body.shared !== undefined);

/** A capture of the user's own, or a note shared with them in a project. */
const find = async (userId: string, id: string) => (await getDb().select().from(captures).where(and(eq(captures.id, id), readableCaptures(userId))).limit(1))[0];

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
        const db = getDb();
        const capture = await find(actor.userId, id);
        if (!capture) return Response.json({ error: 'not found' }, { status: 404 });
        const mine = capture.userId === actor.userId;
        const isNote = capture.kind === 'note' && capture.captureMode === 'note';
        const [readers, canEdit, mates, project] = await Promise.all([
          isNote ? noteReaders(db, actor.userId, capture) : undefined,
          mayChange(db, actor.userId, capture),
          teammateNames(db, actor.userId, [capture.userId]),
          capture.folderId ? projectsRepo.nameForUser(db, actor.userId, capture.folderId) : null,
        ]);
        // Only what the capture page shows; never the R2 key, device or client ids.
        return Response.json({
          id: capture.id,
          kind: capture.kind,
          captureMode: capture.captureMode,
          title: capture.title,
          // Media links are for the account that keeps them. A teammate's note is read as text.
          url: mine ? mediaProxyUrl(capture.r2Key) : '',
          ...(mine ? {} : { teammate: mates.get(capture.userId) ?? 'A teammate' }),
          canEdit,
          ...(readers ? { readers: { ...readers, project } } : {}),
          contentType: capture.contentType,
          bytes: capture.bytes,
          durationSec: capture.durationSec,
          width: capture.width,
          height: capture.height,
          transcript: capture.transcript,
          transcriptStatus: capture.transcriptStatus,
          transcriptError: capture.transcriptError,
          appName: capture.appName,
          // A web note saved before Eavesy recorded whether the user or an assistant saved it.
          ...(capture.kind === 'note' && capture.source === 'web' && !capture.appName && !capture.savedByConnectionId && !capture.noteAuthor
            ? { authorRecorded: false }
            : {}),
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
          updatedAt: capture.updatedAt,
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
        const { title, folderId, text, shared, ifUpdatedAt } = parsed.data;
        const db = getDb();
        const capture = await find(actor.userId, id);
        if (!capture) return Response.json({ error: 'not found' }, { status: 404 });
        // Someone who works in the project may change what a note says. Where it is, and who reads it, is its owner's to say.
        const theirs = capture.userId !== actor.userId;
        if (theirs && (folderId !== undefined || shared !== undefined)) return Response.json({ error: 'not_yours' }, { status: 403 });
        if (theirs && !(await mayChange(db, actor.userId, capture))) return Response.json({ error: 'view_only', message: VIEW_ONLY }, { status: 403 });
        // A project the user can't see is refused, not silently dropped.
        if (folderId && !(await projectsRepo.canUseProject(db, actor.userId, folderId))) {
          return Response.json({ error: 'project_not_found' }, { status: 404 });
        }
        const place = folderId === undefined ? capture.folderId : folderId;
        const shares = folderId !== undefined || shared !== undefined ? ((await projectAccess(db, actor.userId, place))?.shares ?? false) : false;
        // One of `remember`'s memories stays private wherever it is filed.
        const shareable = shares && capture.kind === 'note' && capture.captureMode === 'note'
          && !(shared && (await db.select({ id: agentMemories.captureId }).from(agentMemories).where(eq(agentMemories.captureId, id)).limit(1)).length);
        if (shared && !shareable) return Response.json({ error: 'not_shareable' }, { status: 400 });
        // Only a written note has text of the user's own to edit: a transcript or a context snapshot is a record.
        if (text !== undefined && (capture.kind !== 'note' || capture.captureMode === 'context_snapshot')) {
          return Response.json({ error: 'not_editable' }, { status: 400 });
        }
        let updatedAt = capture.updatedAt;
        if (text !== undefined) {
          const edit = await editNote({ userId: actor.userId, note: capture, text, ifUpdatedAt });
          if (!edit.ok) {
            if (edit.reason === 'quota') return edit.response;
            if (edit.reason === 'conflict') return Response.json({ error: 'conflict', updatedAt: edit.updatedAt }, { status: 409 });
            if (edit.reason === 'too_large') return Response.json({ error: 'note_too_large' }, { status: 413 });
            return Response.json({ error: 'not found' }, { status: 404 });
          }
          updatedAt = edit.updatedAt;
        }
        if (folderId !== undefined || shared !== undefined) await capturesRepo.setProject(db, { captureId: id, userId: actor.userId, folderId: place, shared: shared ?? shares });
        if (title !== undefined) await capturesRepo.rename(db, { captureId: id, userId: capture.userId, title });
        await noteFiled(db, { userId: actor.userId, agent: null, connection: null }, capture, { title, folderId });
        return Response.json({
          ok: true,
          title: title ?? capture.title,
          folderId: folderId === undefined ? capture.folderId : folderId,
          // Renaming or filing moves the change time too; the editor reads it again when it needs it.
          ...(text !== undefined && folderId === undefined && title === undefined && shared === undefined ? { updatedAt } : {}),
        });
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
