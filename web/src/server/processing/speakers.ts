import { and, eq, isNull, sql } from 'drizzle-orm';
import { meetingSegments, transcriptSegments, type meetings } from '@/db/schema';
import { aiRunner, SPEAKER_MODEL } from '@/lib/ai/workers-ai';
import { assignSpeakers, spokenWords } from '@/lib/transcription/speakers';
import { IMPORT_STILL_WANTED } from './import-guard';
import { type Db, type ProcessingEnv, runBatched } from './shared';

/** Shorter than this is a voice note; nobody needs telling apart. */
const MIN_AUDIO_MS = 20_000;
/** The largest file an import can be. A longer recording has no single file anyway. */
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
/**
 * An hour of audio takes the model a couple of minutes; the final summary waits no longer than
 * this, well inside the 15 minutes its claim lasts (SUMMARY_CLAIM_TTL_MS).
 */
const TIMEOUT_MS = 4 * 60 * 1_000;

const CONTENT_TYPES: Record<string, string> = {
  m4a: 'audio/mp4', m4b: 'audio/mp4', mp4: 'audio/mp4', '3gp': 'audio/3gpp', aac: 'audio/aac', wav: 'audio/wav', mp3: 'audio/mpeg',
  webm: 'audio/webm', opus: 'audio/ogg', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac',
};

/** A label this file writes. */
const OURS = /^speaker_\d+$/;

type Line = typeof transcriptSegments.$inferSelect;

/**
 * Tells the voices on a one-track recording apart, once, before its final
 * notes are written. The words stay Whisper's; a second model listens to the
 * whole recording for who spoke when, and each line takes the voice that
 * fills most of it (`speaker_0`, `speaker_1`, ..., renamed by the user like a
 * notetaker's speakers).
 *
 * It needs one audio file that covers the recording, so that a voice keeps its
 * number from start to finish: an import's original file, a browser
 * recording, or a recording that is a single segment. A recording made of
 * many segments (the phone's minutes) has no such file and is left as it is.
 * So is anything already labelled (the Mac's two tracks, a notetaker), a
 * single voice, and any failure: labels are an addition, never a reason for a
 * recording not to finish.
 */
export async function labelSpeakers(
  db: Db,
  env: ProcessingEnv,
  meeting: typeof meetings.$inferSelect,
  lines: Line[],
): Promise<Line[]> {
  try {
    // The Mac's two tracks are left alone. Numbered labels with gaps are finished only when a
    // new run agrees with every label already stored (checked below).
    const unlabelled = lines.filter((line) => line.speakerId === null);
    if (lines.length < 2 || unlabelled.length === 0) return lines;
    if (lines.some((line) => line.speakerId !== null && !OURS.test(line.speakerId))) return lines;
    const lastEnd = lines.reduce((end, line) => Math.max(end, line.endMs), 0);
    if (lastEnd < MIN_AUDIO_MS) return lines;
    const source = await wholeAudio(db, meeting);
    if (!source) return lines;
    const object = await env.AUDIO_BUCKET.get(source.key);
    if (!object || object.size > MAX_AUDIO_BYTES) return lines;

    const contentType = CONTENT_TYPES[source.key.split('.').pop()?.toLowerCase() ?? ''] ?? object.httpMetadata?.contentType;
    if (!contentType) {
      console.log(JSON.stringify({ message: 'speaker labels skipped: unknown audio type', meetingId: meeting.id }));
      return lines;
    }
    const started = Date.now();
    const reply = await withTimeout(
      aiRunner(env, 'speaker-labels').run(SPEAKER_MODEL, {
        audio: { body: object.body, contentType },
        diarize: true,
        detect_language: true,
      }),
      TIMEOUT_MS,
    );
    const result: unknown = reply instanceof Response ? await reply.json() : reply;
    const assigned = assignSpeakers(lines, spokenWords(result));
    console.log(JSON.stringify({
      message: 'speaker labels',
      meetingId: meeting.id,
      ms: Date.now() - started,
      audioMs: lastEnd,
      speakers: new Set(assigned.values()).size,
    }));
    if (assigned.size === 0) return lines;
    // Labels already stored must be the ones this run would give. If they are not (a notetaker's
    // own numbers, or the model numbering the voices differently this time), nothing is added:
    // two numberings in one transcript would name the wrong people.
    if (lines.some((line) => line.speakerId !== null && assigned.get(line.id) !== line.speakerId)) {
      console.log(JSON.stringify({ message: 'speaker labels skipped: stored labels differ', meetingId: meeting.id }));
      return lines;
    }

    // Only lines nobody has labelled meanwhile; an edited line keeps its words and gains a speaker.
    // The model call can take minutes: the recording may have been deleted, or the import
    // cancelled, meanwhile. Each write checks again, as every other import write does.
    const live = meeting.source === 'import'
      ? sql`EXISTS (SELECT 1 FROM recording_imports i JOIN meetings m ON m.id = i.meeting_id
          WHERE i.meeting_id = ${meeting.id} AND ${sql.raw(IMPORT_STILL_WANTED)})`
      : sql`EXISTS (SELECT 1 FROM meetings m WHERE m.id = ${meeting.id} AND m.deleted_at IS NULL)`;
    await runBatched(db, [...assigned].map(([id, speakerId]) =>
      db.update(transcriptSegments).set({ speakerId })
        .where(and(eq(transcriptSegments.id, id), eq(transcriptSegments.meetingId, meeting.id), isNull(transcriptSegments.speakerId), live)),
    ));
    // What was stored, not what was asked for: a write the guard refused must not reach the notes.
    const stored = new Map((await db
      .select({ id: transcriptSegments.id, speakerId: transcriptSegments.speakerId })
      .from(transcriptSegments)
      .where(eq(transcriptSegments.meetingId, meeting.id))).map((row) => [row.id, row.speakerId]));
    return lines.map((line) => ({ ...line, speakerId: stored.get(line.id) ?? line.speakerId }));
  } catch (error) {
    console.warn(JSON.stringify({
      message: 'speaker labels unavailable; transcript left unlabelled',
      meetingId: meeting.id,
      // The name only: a provider's message can repeat what was said.
      error: error instanceof Error ? error.name : 'unknown',
    }));
    return lines;
  }
}

/** The one audio object that holds the whole recording, if there is one. */
async function wholeAudio(db: Db, meeting: typeof meetings.$inferSelect): Promise<{ key: string } | null> {
  if (meeting.audioR2Key) return { key: meeting.audioR2Key };
  const segments = await db
    .select({ r2Key: meetingSegments.r2Key, track: meetingSegments.track })
    .from(meetingSegments)
    .where(eq(meetingSegments.meetingId, meeting.id))
    .limit(2);
  return segments.length === 1 && segments[0].track === 'mixed' ? { key: segments[0].r2Key } : null;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('speaker model timed out'), { name: 'TimeoutError' })), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
