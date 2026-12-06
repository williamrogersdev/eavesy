import { createFileRoute } from '@tanstack/react-router';
import { asc, eq } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { meetingSegments } from '@/db/schema';
import * as meetingsRepo from '@/db/repo/meetings';
import { audioResponse } from '@/server/audio-response';
import { resolveIngestActor } from '@/server/device-auth';

const AUDIO_TYPE = { m4a: 'audio/mp4', webm: 'audio/webm', opus: 'audio/ogg', wav: 'audio/wav', mp3: 'audio/mpeg' } as const;
/** A minute's type from its key's extension (`.m4a` from the apps, `.wav` from the meeting bot), for objects stored without one. */
function segmentType(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  return ext in AUDIO_TYPE ? AUDIO_TYPE[ext as keyof typeof AUDIO_TYPE] : 'audio/mp4';
}

/** Which track of a minute plays when a recording has more than one: the mix, else the speaker's own mic. */
const TRACK_ORDER = { mixed: 0, mic: 1, system: 2 } as const;

type SegmentRow = { idx: number; track: keyof typeof TRACK_ORDER; offsetMs: number; durationMs: number; r2Key: string };

/** One playable track per minute, in order. */
function playableParts(rows: SegmentRow[]): SegmentRow[] {
  const best = new Map<number, SegmentRow>();
  for (const row of rows) {
    const kept = best.get(row.idx);
    if (!kept || TRACK_ORDER[row.track] < TRACK_ORDER[kept.track]) best.set(row.idx, row);
  }
  return [...best.values()].sort((a, b) => a.idx - b.idx);
}

// A recording's audio for a paired device's player: the owner's own, not
// deleted, with Range support so the phone streams and seeks instead of
// downloading the whole file.
//
// A recording finished from its minutes (every phone recording) has no one
// file: `?parts=1` lists them and `?part=N` streams minute N, which a player
// plays one after another.
export const Route = createFileRoute('/api/devices/sessions/$id/audio')({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const db = getDb();
        const meeting = await meetingsRepo.get(db, { meetingId: params.id, userId: actor.userId });
        if (!meeting) return Response.json({ error: 'not_found' }, { status: 404 });
        const query = new URL(request.url).searchParams;

        const part = query.get('part');
        if (query.get('parts') === '1' || part !== null) {
          const rows = await db
            .select({
              idx: meetingSegments.idx,
              track: meetingSegments.track,
              offsetMs: meetingSegments.offsetMs,
              durationMs: meetingSegments.durationMs,
              r2Key: meetingSegments.r2Key,
            })
            .from(meetingSegments)
            .where(eq(meetingSegments.meetingId, meeting.id))
            .orderBy(asc(meetingSegments.idx));
          if (part === null) {
            return Response.json(
              {
                whole: meeting.audioR2Key !== null,
                parts: playableParts(rows).map((row) => ({ index: row.idx, offsetMs: row.offsetMs, durationMs: row.durationMs })),
              },
              { headers: { 'cache-control': 'private, no-store' } },
            );
          }
          const index = /^\d{1,6}$/.test(part) ? Number(part) : NaN;
          const key = playableParts(rows).find((row) => row.idx === index)?.r2Key;
          if (!key) return Response.json({ error: 'not_found' }, { status: 404 });
          return audioResponse(request, key, { cacheControl: 'private, max-age=3600', fallbackType: segmentType(key) });
        }

        if (!meeting.audioR2Key) return Response.json({ error: 'not_found' }, { status: 404 });
        return audioResponse(request, meeting.audioR2Key, {
          cacheControl: 'private, max-age=3600',
          fallbackType: meeting.audioFormat ? AUDIO_TYPE[meeting.audioFormat] : null,
        });
      },
    },
  },
});
