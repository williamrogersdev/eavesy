import { and, eq, isNull } from 'drizzle-orm';
import { meetingSegments, transcriptSegments, type meetings } from '@/db/schema';
import { aiRunner, SPEAKER_MODEL } from '@/lib/ai/workers-ai';
import { assignSpeakers, spokenWords } from '@/lib/transcription/speakers';
import { type Db, type ProcessingEnv, runBatched } from './shared';

/** Shorter than this is a voice note; nobody needs telling apart. */
const MIN_AUDIO_MS = 20_000;
/** The largest file an import can be. A longer recording has no single file anyway. */
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
/** An hour of audio takes the model a couple of minutes; the final summary waits no longer than this. */
const TIMEOUT_MS = 4 * 60 * 1_000;

const CONTENT_TYPES: Record<string, string> = {
  m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', mp3: 'audio/mpeg', webm: 'audio/webm', opus: 'audio/ogg', ogg: 'audio/ogg',
};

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
    if (lines.length < 2 || lines.some((line) => line.speakerId !== null)) return lines;
    const lastEnd = lines.reduce((end, line) => Math.max(end, line.endMs), 0);
    if (lastEnd < MIN_AUDIO_MS) return lines;
    const source = await wholeAudio(db, meeting);
    if (!source) return lines;
    const object = await env.AUDIO_BUCKET.get(source.key);
    if (!object || object.size > MAX_AUDIO_BYTES) return lines;

    const contentType = CONTENT_TYPES[source.key.split('.').pop()?.toLowerCase() ?? ''] ?? object.httpMetadata?.contentType;
    if (!contentType) return lines;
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

    // Only lines nobody has labelled meanwhile; an edited line keeps its words and gains a speaker.
    await runBatched(db, [...assigned].map(([id, speakerId]) =>
      db.update(transcriptSegments).set({ speakerId })
        .where(and(eq(transcriptSegments.id, id), eq(transcriptSegments.meetingId, meeting.id), isNull(transcriptSegments.speakerId))),
    ));
    return lines.map((line) => ({ ...line, speakerId: assigned.get(line.id) ?? line.speakerId }));
  } catch (error) {
    console.warn(JSON.stringify({
      message: 'speaker labels unavailable; transcript left unlabelled',
      meetingId: meeting.id,
      error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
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
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('speaker model timed out')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
