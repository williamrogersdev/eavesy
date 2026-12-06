import { createFileRoute } from '@tanstack/react-router';
import { clampLimit } from '@/lib/http/clamp-limit';
import { z } from 'zod';
import { and, asc, desc, eq, gt, isNull, ne, or, sql } from 'drizzle-orm';
import { type AppDb, getDb } from '@/db/client';
import { activityLog, devices, meetings, summaries, userNotes } from '@/db/schema';
import * as calendarRepo from '@/db/repo/calendar';
import * as meetingsRepo from '@/db/repo/meetings';
import * as activityRepo from '@/db/repo/activity';
import { reportError } from '@/server/observability';
import { EARLY_JOIN_MS, eventBrief, eventTitle, matchEvent } from '@/lib/calendar/match';
import { SYNC_BEHIND_MS } from '@/server/calendar-sync';
import * as projectsRepo from '@/db/repo/projects';
import { isTranscriptionLanguage } from '@/lib/transcription/language';
import { resolveIngestActor } from '@/server/device-auth';
import { guardBurst } from '@/server/rate-limit';

/** Past this offset the list reads as ended, so a client paging through wraps around. */
const MAX_LIST_OFFSET = 100_000;

/** The last time anything another device shows for a meeting changed: its title, summary, transcript or notes. */
const changedAt = sql<number>`max(${meetings.updatedAt}, coalesce(${userNotes.updatedAt}, 0), coalesce(${summaries.generatedAt}, 0), coalesce(${summaries.userEditedAt}, 0))`;

/** What the recording Mac captured: only the microphone (a voice memo or dictation) or the call audio too. */
const captureSource = sql<'mic' | 'mixed' | null>`case
  when exists (select 1 from meeting_segments s where s.meeting_id = ${meetings.id} and s.track = 'system') then 'mixed'
  when exists (select 1 from meeting_segments s where s.meeting_id = ${meetings.id})
    and not exists (select 1 from meeting_segments s where s.meeting_id = ${meetings.id} and s.track <> 'mic') then 'mic'
end`;

const createSessionSchema = z.object({
  clientSessionId: z.string().uuid(),
  title: z.string().trim().min(1).max(200).optional(),
  language: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((language) => (language && isTranscriptionLanguage(language) ? language : undefined)),
  contextBlurb: z.string().trim().max(4_000).optional(),
  localFolderSlug: z.string().trim().max(200).optional(),
  projectId: z.string().trim().min(1).max(100).optional(),
  archiveFormat: z.enum(['m4a', 'webm', 'opus']).default('m4a'),
  // A Meeting recording (mic and call audio) is linked to the calendar event it falls in.
  kind: z.enum(['meeting']).optional(),
  // When the recording began on the Mac: the session may be created later, after a spell offline.
  startedAt: z.number().int().positive().optional(),
});

/** The Mac's title for a Meeting recording it has not named, which a calendar event's title replaces. */
const UNNAMED_MEETING_TITLE = 'Meeting recording';
/**
 * How far back a client's `startedAt` is believed. Events are kept from a day
 * back (SYNC_BEHIND_MS), so an older recording could only meet stale rows.
 */
const STARTED_AT_TRUST_MS = SYNC_BEHIND_MS;

export const Route = createFileRoute('/api/sessions/')({
  server: {
    handlers: {
      // Finished meetings this device did not record, so a second Mac can show them.
      // With changedSince: finished meetings from any device changed after that time,
      // oldest change first, so a Mac can bring edits made elsewhere into its copies.
      GET: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const search = new URL(request.url).searchParams;
        const limit = clampLimit(search.get('limit'), 50, 200);
        const offset = Math.max(Math.floor(Number(search.get('offset')) || 0), 0);
        const sinceValue = Math.floor(Number(search.get('changedSince')));
        const since = search.has('changedSince') ? (Number.isFinite(sinceValue) ? Math.max(sinceValue, 0) : 0) : null;
        // With afterId, (changedSince, afterId) is the last meeting the client handled: meetings
        // changed at that same moment with a later id still come, so ties across pages are not lost.
        const afterId = search.get('afterId')?.slice(0, 100) || null;
        // A phone keeps no copies of its own, so it asks for its own recordings too.
        const everyDevice = search.get('all') === '1';
        if (offset > MAX_LIST_OFFSET) return Response.json({ items: [] });
        const query = getDb()
          .select({
            id: meetings.id,
            title: meetings.title,
            startedAt: meetings.startedAt,
            durationSec: meetings.durationSec,
            source: meetings.source,
            updatedAt: meetings.updatedAt,
            changedAt,
            captureSource,
            deviceId: meetings.deviceId,
            deviceName: devices.name,
          })
          .from(meetings)
          .leftJoin(devices, eq(devices.id, meetings.deviceId))
          .leftJoin(userNotes, eq(userNotes.meetingId, meetings.id))
          .leftJoin(summaries, eq(summaries.meetingId, meetings.id))
          .where(
            and(
              eq(meetings.userId, actor.userId),
              eq(meetings.status, 'complete'),
              isNull(meetings.deletedAt),
              since !== null
                ? afterId
                  ? or(gt(changedAt, since), and(eq(changedAt, since), gt(meetings.id, afterId)))
                  : gt(changedAt, since)
                : actor.deviceId && !everyDevice
                  ? or(isNull(meetings.deviceId), ne(meetings.deviceId, actor.deviceId))
                  : undefined,
            ),
          );
        const items = await (since !== null
          ? query.orderBy(asc(changedAt), asc(meetings.id)).limit(limit)
          : query.orderBy(desc(meetings.startedAt), desc(meetings.id)).limit(limit).offset(offset));
        return Response.json({
          items: items.map(({ deviceId, ...item }) => ({
            ...item,
            thisDevice: !!actor.deviceId && deviceId === actor.deviceId,
          })),
        });
      },
      POST: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const limited = await guardBurst(actor.userId, 'session-create');
        if (limited) return limited;

        const parsed = createSessionSchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', issues: parsed.error.issues }, { status: 400 });
        }

        const db = getDb();
        const existing = (
          await db
            .select({ id: meetings.id, status: meetings.status, calendarEventId: meetings.calendarEventId })
            .from(meetings)
            .where(
              and(
                eq(meetings.userId, actor.userId),
                eq(meetings.clientSessionId, parsed.data.clientSessionId),
              ),
            )
            .limit(1)
        )[0];
        if (existing) {
          // A retry after the start was saved but the request failed: log the start if it isn't yet.
          await logStart(db, actor, existing.id, parsed.data.kind, { once: true });
          // A retry after the claim below failed: make it now.
          if (existing.calendarEventId) await calendarRepo.markRecorded(db, actor.userId, existing.calendarEventId, existing.id);
          return Response.json({
            meetingId: existing.id,
            nextSegmentIdx: 0,
            nextPartNumber: 1,
            status: existing.status,
            idempotent: true,
          });
        }

        const projectId = parsed.data.projectId && (await projectsRepo.canUseProject(db, actor.userId, parsed.data.projectId))
          ? parsed.data.projectId
          : undefined;
        // Linking is a nicety: a calendar lookup that fails never fails the recording.
        const event = parsed.data.kind === 'meeting'
          ? await calendarEventFor(db, actor.userId, parsed.data.startedAt).catch((error: unknown) => {
            reportError('[sessions] calendar match', error, { userId: actor.userId, clientSessionId: parsed.data.clientSessionId, startedAt: parsed.data.startedAt });
            return null;
          })
          : null;
        const eventName = event ? eventTitle(event.title) : null;
        const named = parsed.data.title && parsed.data.title !== UNNAMED_MEETING_TITLE;
        const meetingId = await meetingsRepo.start(db, {
          userId: actor.userId,
          source: actor.deviceId ? ((await devicePlatform(db, actor.deviceId)) === 'ios' ? 'ios' : 'desktop') : 'web',
          title: eventName && !named ? eventName : parsed.data.title,
          language: parsed.data.language,
          contextBlurb: event ? [parsed.data.contextBlurb, eventBrief(event)].filter(Boolean).join('\n\n') : parsed.data.contextBlurb,
          calendarEventId: event?.id,
          kind: parsed.data.kind,
          folderId: projectId,
          localFolderSlug: parsed.data.localFolderSlug,
          deviceId: actor.deviceId,
          clientSessionId: parsed.data.clientSessionId,
          isAnonymous: false,
          audioFormat: parsed.data.archiveFormat,
          recordedAt: parsed.data.startedAt,
        });
        await logStart(db, actor, meetingId, parsed.data.kind);
        // Every recording in the event's slot is linked to it (a restart, or a
        // second Meeting recording); the event points at the first one.
        if (event) await calendarRepo.markRecorded(db, actor.userId, event.id, meetingId);

        return Response.json(
          { meetingId, nextSegmentIdx: 0, nextPartNumber: 1, status: 'recording' },
          { status: 201 },
        );
      },
    },
  },
});

/**
 * The session's meeting.start activity row and its meeting_started product event.
 * Never fails the recording; with `once`, skipped when the row is already there.
 */
async function logStart(
  db: AppDb,
  actor: { userId: string; deviceId?: string | null },
  meetingId: string,
  kind: 'meeting' | undefined,
  opts: { once?: boolean } = {},
) {
  try {
    if (opts.once) {
      const logged = await db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(and(eq(activityLog.meetingId, meetingId), eq(activityLog.eventType, 'meeting.start')))
        .limit(1);
      if (logged.length) return;
    }
    await activityRepo.log(db, {
      userId: actor.userId,
      eventType: 'meeting.start',
      meetingId,
      metadata: { source: actor.deviceId ? 'desktop' : 'web', kind: kind ?? 'recording' },
    });
  } catch (error) {
    reportError('[sessions] activity log', error, { userId: actor.userId, meetingId });
  }
}

/**
 * The caller's calendar event a Meeting recording begun at `startedAt`
 * belongs to. Without a believable start there is none: matching on the
 * upload time could name it after a later call.
 */
async function calendarEventFor(db: AppDb, userId: string, startedAt: number | undefined) {
  const now = Date.now();
  // A little ahead of the server clock is a skewed Mac clock, not the future.
  if (!startedAt || startedAt > now + 5 * 60 * 1000 || startedAt < now - STARTED_AT_TRUST_MS) return null;
  const events = await calendarRepo.eventsAround(db, userId, startedAt, startedAt + EARLY_JOIN_MS);
  return matchEvent(events, startedAt);
}

async function devicePlatform(db: ReturnType<typeof getDb>, deviceId: string): Promise<string | undefined> {
  return (await db.select({ platform: devices.platform }).from(devices).where(eq(devices.id, deviceId)).limit(1))[0]?.platform;
}
