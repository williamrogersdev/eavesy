import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import type { AppDb } from '../client';
import { captures, devices, meetings, summaries } from '../schema';
import { DEVICE_SHARED_KINDS } from './captures';
import { clipPreview, type FeedItem, type TablePosition } from '@/lib/device-changes';

interface Args {
  userId: string;
  /** The asking device, for `thisDevice`. */
  deviceId?: string | null;
  after: TablePosition | null;
  limit: number;
}

const AUDIO_CONTENT_TYPE = { m4a: 'audio/mp4', webm: 'audio/webm', opus: 'audio/ogg' } as const;

/**
 * Finished recordings from every device, changed after `after`, oldest change
 * first. Unlike the lists, deleted ones are kept (with `deletedAt`) so a client
 * can remove them. A recording deleted before it finished never reached a
 * client and is left out.
 */
export async function listRecordingChanges(db: AppDb, args: Args): Promise<FeedItem[]> {
  const rows = await db
    .select({
      id: meetings.id,
      clientId: meetings.clientSessionId,
      title: meetings.title,
      tldr: summaries.tldr,
      audioR2Key: meetings.audioR2Key,
      audioFormat: meetings.audioFormat,
      bytes: meetings.audioBytes,
      durationSec: meetings.durationSec,
      startedAt: meetings.startedAt,
      updatedAt: meetings.updatedAt,
      deletedAt: meetings.deletedAt,
      deviceId: meetings.deviceId,
      origin: meetings.source,
      recordingKind: meetings.kind,
      calendarEventId: meetings.calendarEventId,
      deviceName: devices.name,
    })
    .from(meetings)
    .leftJoin(devices, eq(devices.id, meetings.deviceId))
    .leftJoin(summaries, eq(summaries.meetingId, meetings.id))
    .where(
      and(
        eq(meetings.userId, args.userId),
        eq(meetings.status, 'complete'),
        args.after
          ? or(
              gt(meetings.updatedAt, args.after.updatedAt),
              and(eq(meetings.updatedAt, args.after.updatedAt), gt(meetings.id, args.after.id)),
            )
          : undefined,
      ),
    )
    .orderBy(asc(meetings.updatedAt), asc(meetings.id))
    .limit(args.limit);
  return rows.map((row) => ({
    type: 'session',
    id: row.id,
    clientId: row.clientId,
    kind: 'recording',
    title: row.title,
    preview: clipPreview(row.tldr),
    contentType: row.audioR2Key
      ? AUDIO_CONTENT_TYPE[row.audioFormat === 'webm' || row.audioFormat === 'opus' ? row.audioFormat : 'm4a']
      : null,
    bytes: row.bytes,
    durationSec: row.durationSec,
    createdAt: row.startedAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    hasThumb: false,
    deviceName: row.deviceName,
    thisDevice: !!args.deviceId && row.deviceId === args.deviceId,
    source: row.origin ?? null,
    meeting: row.recordingKind === 'meeting' || row.calendarEventId !== null || row.origin === 'bot',
  }));
}

/** Device-shared captures (images and notes) from every device, deleted ones included. */
export async function listCaptureChanges(db: AppDb, args: Args): Promise<FeedItem[]> {
  const rows = await db
    .select({
      id: captures.id,
      clientId: captures.clientCaptureId,
      kind: captures.kind,
      captureMode: captures.captureMode,
      title: captures.title,
      // A note's transcript is its whole text, which the client downloads anyway.
      transcript: sql<string | null>`CASE WHEN ${captures.kind} = 'note' THEN NULL ELSE ${captures.transcript} END`,
      contentType: captures.contentType,
      bytes: captures.bytes,
      durationSec: captures.durationSec,
      createdAt: captures.createdAt,
      updatedAt: captures.updatedAt,
      deletedAt: captures.deletedAt,
      hasThumb: sql<number>`${captures.thumbR2Key} IS NOT NULL`,
      deviceId: captures.deviceId,
      origin: captures.source,
      deviceName: devices.name,
    })
    .from(captures)
    .leftJoin(devices, eq(devices.id, captures.deviceId))
    .where(
      and(
        eq(captures.userId, args.userId),
        inArray(captures.kind, [...DEVICE_SHARED_KINDS]),
        args.after
          ? or(
              gt(captures.updatedAt, args.after.updatedAt),
              and(eq(captures.updatedAt, args.after.updatedAt), gt(captures.id, args.after.id)),
            )
          : undefined,
      ),
    )
    .orderBy(asc(captures.updatedAt), asc(captures.id))
    .limit(args.limit);
  return rows.map((row) => ({
    type: 'capture',
    id: row.id,
    clientId: row.clientId,
    kind: row.kind === 'note' ? 'note' : row.captureMode === 'photo' ? 'photo' : 'screenshot',
    title: row.title,
    preview: clipPreview(row.transcript),
    contentType: row.contentType,
    bytes: row.bytes,
    durationSec: row.durationSec,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    hasThumb: !!row.hasThumb,
    deviceName: row.deviceName,
    thisDevice: !!args.deviceId && row.deviceId === args.deviceId,
    source: row.origin ?? null,
    meeting: false,
  }));
}
