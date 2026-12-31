import { createFileRoute } from '@tanstack/react-router';
import { isAutomaticNoteTitle, noteTitleAfterEdit, noteTitleFromText } from '@/lib/captures/note-title';
import { clampLimit } from '@/lib/http/clamp-limit';
import { headerText } from '@/lib/http/header-text';
import { readCappedBody } from '@/lib/http/cap-body';
import { sha256Hex } from '@/lib/sha256';
import { z } from 'zod';
import { getDb } from '@/db/client';
import { pid } from '@/db/ids';
import { devices } from '@/db/schema';
import { eq } from 'drizzle-orm';
import * as capturesRepo from '@/db/repo/captures';
import { resolveIngestActor } from '@/server/device-auth';
import { noteEntry } from '@/server/vault';
import { publishSync } from '@/server/drops-hub';
import { bucket, captureKey, deleteObject, putObject } from '@/server/r2';
import { guardUserQuota, refundUserQuota } from '@/server/rate-limit';
import { emitWebhookEvent, webhookEnv, webhookItem } from '@/server/webhooks';

const MAX_OFFSET = 100_000;

const IMAGE = { kind: 'image', captureMode: 'screenshot', maxBytes: 50 * 1024 * 1024, title: 'Screenshot' } as const;
// The Mac's own limit for a note.
const NOTE = { kind: 'note', captureMode: 'note', maxBytes: 1024 * 1024, title: 'Note', ext: 'md' } as const;

const TYPES: Record<string, { ext: string } & (typeof IMAGE | typeof NOTE)> = {
  'image/png': { ext: 'png', ...IMAGE },
  'image/jpeg': { ext: 'jpg', ...IMAGE },
  'image/webp': { ext: 'webp', ...IMAGE },
  'image/gif': { ext: 'gif', ...IMAGE },
  'image/heic': { ext: 'heic', ...IMAGE },
  'text/markdown': NOTE,
};

const clientIdSchema = z.string().uuid();
/**
 * How a Mac names a note it edits: the id it gave a note it made, or the
 * server's id for a note it brought in from the web, an agent or another Mac,
 * which has no id of the Mac's own.
 */
const noteRefSchema = z.union([
  z.string().uuid().transform((clientCaptureId) => ({ clientCaptureId })),
  z.string().regex(/^cap_[0-9A-HJKMNP-TV-Z]{26}$/).transform((captureId) => ({ captureId })),
]);
/** The SHA-256 of the text an edit started from, in hex. */
const baseSchema = z.string().regex(/^[0-9a-f]{64}$/);

// What an image was taken with, when the uploader says. Without it, a screenshot.
const imageModeSchema = z.enum(['photo', 'screenshot']);

async function devicePlatform(db: ReturnType<typeof getDb>, deviceId: string | undefined): Promise<string | undefined> {
  if (!deviceId) return undefined;
  return (await db.select({ platform: devices.platform }).from(devices).where(eq(devices.id, deviceId)).limit(1))[0]?.platform;
}

// Screenshots, pasted images and notes from the Mac app, so the user's other Macs can
// show them in their history. Device-token auth, like /api/sessions.
export const Route = createFileRoute('/api/devices/captures/')({
  server: {
    handlers: {
      // Images and notes this device did not upload, newest first.
      GET: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const search = new URL(request.url).searchParams;
        const limit = clampLimit(search.get('limit'), 50, 200);
        // Notes changed since a cursor, from every device: how edits reach the user's other Macs.
        if (search.has('changedSince')) {
          const since = Math.max(Math.floor(Number(search.get('changedSince')) || 0), 0);
          const afterId = search.get('after') ?? '';
          const items = await capturesRepo.listNoteChanges(getDb(), { userId: actor.userId, since, afterId, limit });
          return Response.json({ items });
        }
        const offset = Math.max(Math.floor(Number(search.get('offset')) || 0), 0);
        if (offset > MAX_OFFSET) return Response.json({ items: [] });
        const items = await capturesRepo.listForDevice(getDb(), {
          userId: actor.userId,
          // A phone keeps no copies of its own, so it asks for its own captures too.
          exceptDeviceId: search.get('all') === '1' ? undefined : actor.deviceId,
          limit,
          offset,
        });
        return Response.json({ items });
      },

      // Raw image or note body. Idempotent on x-client-capture-id, so a retried upload
      // (or one whose response was lost) never makes a second copy.
      POST: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }

        const clientId = clientIdSchema.safeParse(request.headers.get('x-client-capture-id'));
        if (!clientId.success) return Response.json({ error: 'invalid x-client-capture-id' }, { status: 400 });
        const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        // Own keys only: `constructor` or `__proto__` must not pass as a type.
        const type = Object.hasOwn(TYPES, contentType) ? TYPES[contentType] : undefined;
        if (!type) return Response.json({ error: `unsupported media type: ${contentType || 'unknown'}` }, { status: 415 });
        const bytes = Number(request.headers.get('content-length') ?? '');
        if (!Number.isFinite(bytes) || bytes <= 0) return Response.json({ error: 'empty or unsized upload' }, { status: 411 });
        if (bytes > type.maxBytes) {
          return Response.json({ error: `${type.kind} too large (${type.maxBytes / (1024 * 1024)} MB max)` }, { status: 413 });
        }
        if (!request.body) return Response.json({ error: 'empty upload' }, { status: 400 });
        const modeHeader = request.headers.get('x-capture-mode');
        const mode = modeHeader === null ? null : imageModeSchema.safeParse(modeHeader.trim().toLowerCase());
        if (mode && !mode.success) return Response.json({ error: 'invalid x-capture-mode' }, { status: 400 });

        const db = getDb();
        const existing = await capturesRepo.getByClientId(db, { userId: actor.userId, clientCaptureId: clientId.data });
        if (existing) return Response.json({ id: existing.id, idempotent: true });

        const source = (await devicePlatform(db, actor.deviceId)) === 'ios' ? 'ios' : 'desktop';
        const chargedAt = Date.now();
        const overQuota = await guardUserQuota(actor.userId, 'capture-sync', chargedAt);
        if (overQuota) return overQuota;

        // A quick note leaves the Mac titled "Note"; it is named after its first line once the text is read.
        let title = headerText(request.headers.get('x-title')) || type.title;
        const capturedAt = Math.floor(Number(request.headers.get('x-captured-at')));
        const createdAt = Number.isFinite(capturedAt) && capturedAt > 0 && capturedAt <= Date.now() + 60_000 ? capturedAt : Date.now();

        // One id names both the row and its R2 object.
        const captureId = pid('cap');
        const r2Key = captureKey({ userId: actor.userId, captureId, ext: type.ext });
        // A note's text is kept on the row too, so search and MCP can read it without R2.
        let noteText: string | null = null;
        try {
          if (type.kind === 'note') {
            // Null when the body runs past content-length; shorter is caught below.
            const body = await readCappedBody(request.body, bytes);
            if (!body || body.byteLength !== bytes) throw new Error('note length does not match content-length');
            // Lossy on purpose, as the Mac reads notes: bad bytes become U+FFFD in the
            // searchable copy rather than stopping the note syncing. R2 keeps the original.
            noteText = new TextDecoder().decode(body);
            if (isAutomaticNoteTitle(title, noteText)) title = noteTitleFromText(noteText);
            await putObject(r2Key, body, contentType);
          } else {
            const { readable, writable } = new FixedLengthStream(bytes);
            const piped = (request.body as unknown as ReadableStream).pipeTo(writable);
            await Promise.all([putObject(r2Key, readable as unknown as Parameters<typeof putObject>[1], contentType), piped]);
          }
        } catch {
          // The Mac retries an interrupted upload under a new id, so nothing
          // written here is wanted, and only a stored capture counts.
          await deleteObject(r2Key).catch((cause: unknown) => console.warn('[device-captures] orphan cleanup failed', r2Key, cause));
          await refundUserQuota(actor.userId, 'capture-sync', chargedAt);
          return Response.json({ error: 'upload interrupted' }, { status: 400 });
        }

        // The user's other Macs are told first, so the note is on its way to them
        // while the webhook is queued.
        const created = async (id: string) => {
          // The note is stored: a log entry that fails is no reason to send it again.
          if (type.kind === 'note') await noteEntry(db, id, { userId: actor.userId, agent: null, connection: null }, 'created', null, { now: createdAt }).catch((cause: unknown) => console.warn('[device-captures] note not logged', id, cause));
          await publishSync(actor.userId, actor.deviceId);
          await emitWebhookEvent(webhookEnv(), actor.userId, 'capture.created', webhookItem({ id, kind: type.kind, title, createdAt }));
        };
        try {
          const id = await capturesRepo.create(db, {
            id: captureId,
            userId: actor.userId,
            kind: type.kind,
            captureMode: type.kind === 'image' && mode?.success ? mode.data : type.captureMode,
            source,
            title,
            r2Key,
            contentType,
            bytes,
            clientCaptureId: clientId.data,
            deviceId: actor.deviceId ?? null,
            createdAt,
            ...(noteText === null ? {} : { transcript: noteText, transcriptStatus: 'complete' as const }),
          });
          await created(id);
          return Response.json({ id }, { status: 201 });
        } catch (error) {
          // The error may have come after the row was written (a lost
          // reply): then this capture is stored, and stays.
          const winner = await capturesRepo.getByClientId(db, { userId: actor.userId, clientCaptureId: clientId.data });
          if (winner?.id === captureId) {
            await created(captureId);
            return Response.json({ id: captureId }, { status: 201 });
          }
          // No row points at this object, so don't leave it behind, and this
          // request stored nothing, so it doesn't count.
          await deleteObject(r2Key).catch((cause: unknown) => console.warn('[device-captures] orphan cleanup failed', r2Key, cause));
          await refundUserQuota(actor.userId, 'capture-sync', chargedAt);
          // Two uploads of the same capture raced: the other one won.
          if (winner) return Response.json({ id: winner.id, idempotent: true });
          throw error;
        }
      },

      // A note edited on one of the user's Macs: its whole new text, under the id
      // the Mac that wrote it gave it. Any of the user's devices may edit it. 404
      // when there is no such note yet, so the Mac uploads it with POST instead.
      PUT: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const ref = noteRefSchema.safeParse(request.headers.get('x-client-capture-id'));
        if (!ref.success) return Response.json({ error: 'invalid x-client-capture-id' }, { status: 400 });
        // The text the Mac's edit started from. Without it (Macs built before it was sent) the last write wins.
        const baseHeader = request.headers.get('x-base-sha256');
        const base = baseHeader === null ? undefined : baseSchema.safeParse(baseHeader.trim().toLowerCase());
        if (base && !base.success) return Response.json({ error: 'invalid x-base-sha256' }, { status: 400 });
        // A note the Mac knows by the server's id was made elsewhere (an agent, the web, another Mac), so others
        // may have changed it since. An edit to one must say what it started from: Macs that send no base were
        // always answered 400 for these ids, and still are, rather than now overwriting an agent's addition.
        if (!base && 'captureId' in ref.data) return Response.json({ error: 'x-base-sha256 required' }, { status: 400 });
        const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'text/markdown') {
          return Response.json({ error: `unsupported media type: ${contentType || 'unknown'}` }, { status: 415 });
        }
        const bytes = Number(request.headers.get('content-length') ?? '');
        if (!Number.isFinite(bytes) || bytes <= 0) return Response.json({ error: 'empty or unsized upload' }, { status: 411 });
        if (bytes > NOTE.maxBytes) return Response.json({ error: `note too large (${NOTE.maxBytes / (1024 * 1024)} MB max)` }, { status: 413 });
        if (!request.body) return Response.json({ error: 'empty upload' }, { status: 400 });
        // The change time the editor started from: a note changed since is not overwritten.
        const ifHeader = request.headers.get('x-if-updated-at');
        // Digits only: Number('') is 0, which every note is newer than.
        const ifUpdatedAt = ifHeader === null ? undefined : /^\d+$/.test(ifHeader.trim()) ? Number(ifHeader.trim()) : NaN;
        if (ifUpdatedAt !== undefined && !Number.isSafeInteger(ifUpdatedAt)) {
          return Response.json({ error: 'invalid x-if-updated-at' }, { status: 400 });
        }

        const db = getDb();
        const lookup = () =>
          'clientCaptureId' in ref.data
            ? capturesRepo.getByClientId(db, { userId: actor.userId, clientCaptureId: ref.data.clientCaptureId })
            : capturesRepo.get(db, { userId: actor.userId, captureId: ref.data.captureId });
        const existing = await lookup();
        if (!existing || existing.deletedAt !== null || existing.kind !== 'note') {
          return Response.json({ error: 'not found' }, { status: 404 });
        }
        // Read (at most 1 MB) before anything is charged or stored. Null when the
        // body runs past content-length; any other failure is left to throw.
        const body = await readCappedBody(request.body, bytes);
        if (!body || body.byteLength !== bytes) return Response.json({ error: 'upload interrupted' }, { status: 400 });
        const text = new TextDecoder().decode(body);
        // The same text again (a retry whose reply was lost): nothing to store or
        // announce, and nothing charged, whatever it started from.
        if (existing.transcript === text) return Response.json({ id: existing.id, updatedAt: existing.updatedAt, unchanged: true });
        // Changed since the Mac read it (an agent added to it, or it was edited on the
        // web or another Mac): nothing is overwritten. The Mac gets the text that is
        // there now, so it can keep both without asking again.
        // A note's text is on its row; a note stored before that was kept has it only in R2.
        const textOf = async (note: typeof existing) => note.transcript ?? (await (await bucket().get(note.r2Key))?.text()) ?? null;
        const conflict = async (note: typeof existing) => {
          if (ifUpdatedAt !== undefined && note.updatedAt > ifUpdatedAt) return true;
          if (base?.success !== true) return false;
          // Text that cannot be read cannot be shown to match: refused, never overwritten.
          const now = await textOf(note);
          return now === null || (await sha256Hex(now)) !== base.data;
        };
        const conflictReply = async (note: typeof existing) => {
          const now = await textOf(note);
          // Without the text the Mac tries again later, rather than take an empty note for the real one.
          if (now === null) return Response.json({ error: 'conflict', id: note.id, updatedAt: note.updatedAt }, { status: 409 });
          return Response.json({ error: 'conflict', id: note.id, updatedAt: note.updatedAt, text: now, sha256: await sha256Hex(now) }, { status: 409 });
        };
        if (await conflict(existing)) return conflictReply(existing);

        const chargedAt = Date.now();
        const overQuota = await guardUserQuota(actor.userId, 'capture-sync', chargedAt);
        if (overQuota) return overQuota;
        // The new text goes to an object of its own, and the row moves to it in
        // one write: the row and its object always agree, and a note deleted
        // meanwhile keeps the text it had.
        const r2Key = captureKey({ userId: actor.userId, captureId: `${existing.id}-${pid('v')}`, ext: NOTE.ext });
        const discard = async () => {
          await deleteObject(r2Key).catch((cause: unknown) => console.warn('[device-captures] orphan cleanup failed', r2Key, cause));
          await refundUserQuota(actor.userId, 'capture-sync', chargedAt);
        };
        // The row moves only from the object it pointed at when read, so of two
        // edits racing, each removes exactly the object it replaced and none is
        // left unreferenced. One that lost the race reads the row again and retries.
        let current: { r2Key: string } = existing;
        try {
          await putObject(r2Key, body, contentType);
          for (let attempt = 0; attempt < 3; attempt++) {
            const change = await capturesRepo.personEdit(db, actor.userId, existing.id, current.r2Key);
            const updatedAt = await capturesRepo.replaceNote(db, {
              captureId: existing.id,
              userId: actor.userId,
              text,
              bytes,
              r2Key,
              ifR2Key: current.r2Key,
              ifNotUpdatedAfter: ifUpdatedAt,
              // The Mac sends its own title with every edit, "Note" for a quick note: a title someone chose is kept.
              title: noteTitleAfterEdit({ current: existing.title, before: existing.transcript, after: text, sent: headerText(request.headers.get('x-title')) }),
              change,
            });
            if (updatedAt !== null) {
              const replaced = current.r2Key;
              await publishSync(actor.userId, actor.deviceId);
              if (!change) await deleteObject(replaced).catch((cause: unknown) => console.error('[device-captures] replaced note object left behind', replaced, cause));
              return Response.json({ id: existing.id, updatedAt });
            }
            const now = await lookup();
            if (!now || now.deletedAt !== null || now.kind !== 'note') {
              await discard();
              return Response.json({ error: 'not found' }, { status: 404 });
            }
            // Edited elsewhere since the editor read it: nothing of this edit is kept.
            if (await conflict(now)) {
              await discard();
              return conflictReply(now);
            }
            current = now;
          }
        } catch (error) {
          await discard();
          throw error;
        }
        // Edited elsewhere at every try: the Mac sends it again later.
        await discard();
        return Response.json({ error: 'note is being edited elsewhere' }, { status: 409 });
      },
    },
  },
});
