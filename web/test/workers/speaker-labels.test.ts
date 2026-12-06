import { applyD1Migrations } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema';
import { labelSpeakers } from '../../src/server/processing/speakers';
import type { ProcessingEnv } from '../../src/server/processing/shared';
import { insertMeeting, insertSegment, insertUser, resetTables, runtimeEnv, testEnv } from './support';

const db = drizzle(testEnv.DB, { schema });
const KEY = 'users/u-speakers/meetings/m-speakers/import/original.wav';
/** Two voices: one talks for the first 12 seconds, the other after. */
const TWO_VOICES = { results: { channels: [{ alternatives: [{ words: [
  { word: 'a', start: 0, end: 12, speaker: 4 }, { word: 'b', start: 12.5, end: 30, speaker: 1 },
] }] }] } };

async function lines() {
  return db.select().from(schema.transcriptSegments).orderBy(schema.transcriptSegments.startMs);
}
async function seed(audioR2Key: string | undefined = KEY) {
  await insertUser('u-speakers');
  await insertMeeting({ id: 'm-speakers', userId: 'u-speakers', status: 'processing', source: 'import', audioR2Key });
  await testEnv.DB.prepare(
    `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, text) VALUES
     ('l1', 'm-speakers', 0, 6000, 'Shall we start?'), ('l2', 'm-speakers', 6000, 12000, 'Three things today.'), ('l3', 'm-speakers', 13000, 29000, 'The booking page works.')`,
  ).run();
  await testEnv.DB.prepare(`INSERT INTO recording_imports (meeting_id, user_id, fingerprint, segment_count, duration_ms, state, created_at) VALUES ('m-speakers', 'u-speakers', 'f', 1, 30000, 'processing', 0)`).run();
  await testEnv.AUDIO_BUCKET.put(KEY, new Uint8Array([1, 2, 3]));
  return (await db.select().from(schema.meetings))[0];
}
const env = (run: (model: string, input: unknown) => Promise<unknown>) => runtimeEnv(undefined, { run }) as unknown as ProcessingEnv;

beforeAll(async () => { await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS); });
beforeEach(async () => {
  await resetTables('transcript_segments', 'meeting_segments', 'recording_imports', 'meetings', 'users');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

it('labels each line of a one-file recording with the voice that spoke it', async () => {
  const meeting = await seed();
  const calls: { model: string; input: { audio?: { body?: unknown; contentType?: string }; diarize?: boolean } }[] = [];
  const labelled = await labelSpeakers(db, env(async (model, input) => { calls.push({ model, input: input as never }); return TWO_VOICES; }), meeting, await lines());
  expect(calls).toHaveLength(1);
  expect(calls[0].model).toBe('@cf/deepgram/nova-3');
  expect(calls[0].input.audio?.contentType).toBe('audio/wav');
  expect(calls[0].input.diarize).toBe(true);
  // The request the binding gets: the stored file as a stream, with its type beside it.
  expect(Object.keys(calls[0].input).sort()).toEqual(['audio', 'detect_language', 'diarize']);
  expect(calls[0].input.audio?.body).toBeInstanceOf(ReadableStream);
  expect(labelled.map((line) => line.speakerId)).toEqual(['speaker_0', 'speaker_0', 'speaker_1']);
  expect((await lines()).map((line) => line.speakerId)).toEqual(['speaker_0', 'speaker_0', 'speaker_1']);

  // Already labelled: the recording is not listened to again.
  await labelSpeakers(db, env(async () => { throw new Error('should not be called'); }), meeting, await lines());
  expect(calls).toHaveLength(1);
});

it('leaves the transcript as it is when the model fails, hears one voice, or there is no single file', async () => {
  const meeting = await seed();
  const down = await labelSpeakers(db, env(async () => { throw new Error('model unavailable'); }), meeting, await lines());
  expect(down.map((line) => line.speakerId)).toEqual([null, null, null]);

  const oneVoice = { results: { channels: [{ alternatives: [{ words: [{ word: 'a', start: 0, end: 30, speaker: 0 }] }] }] } };
  await labelSpeakers(db, env(async () => oneVoice), meeting, await lines());
  expect((await lines()).map((line) => line.speakerId)).toEqual([null, null, null]);

  // A recording in several segments has no file that covers it.
  await resetTables('transcript_segments', 'meeting_segments', 'recording_imports', 'meetings', 'users');
  const parts = await seed(undefined);
  await testEnv.DB.prepare(`UPDATE meetings SET audio_r2_key = NULL`).run();
  await insertSegment({ id: 's0', meetingId: 'm-speakers', idx: 0, r2Key: KEY });
  await insertSegment({ id: 's1', meetingId: 'm-speakers', idx: 1, r2Key: KEY });
  let called = 0;
  await labelSpeakers(db, env(async () => { called += 1; return TWO_VOICES; }), { ...parts, audioR2Key: null }, await lines());
  expect(called).toBe(0);
});

it('finishes labels a stopped write left half done, and leaves other labels and cancelled imports alone', async () => {
  const meeting = await seed();
  await testEnv.DB.prepare(`UPDATE transcript_segments SET speaker_id = 'speaker_0' WHERE id = 'l1'`).run();
  await labelSpeakers(db, env(async () => TWO_VOICES), meeting, await lines());
  expect((await lines()).map((line) => line.speakerId)).toEqual(['speaker_0', 'speaker_0', 'speaker_1']);

  // Stored numbers that a new run would give differently: nothing is added beside them.
  await testEnv.DB.prepare(`UPDATE transcript_segments SET speaker_id = CASE id WHEN 'l1' THEN 'speaker_1' ELSE NULL END`).run();
  await labelSpeakers(db, env(async () => TWO_VOICES), meeting, await lines());
  expect((await lines()).map((line) => line.speakerId)).toEqual(['speaker_1', null, null]);

  // The Mac's own labels are never mixed with numbered ones.
  await testEnv.DB.prepare(`UPDATE transcript_segments SET speaker_id = CASE id WHEN 'l1' THEN 'you' ELSE NULL END`).run();
  let called = 0;
  await labelSpeakers(db, env(async () => { called += 1; return TWO_VOICES; }), meeting, await lines());
  expect(called).toBe(0);

  // No recording_imports row in the processing state: the import is gone, so nothing is written.
  await testEnv.DB.prepare(`UPDATE transcript_segments SET speaker_id = NULL`).run();
  await testEnv.DB.prepare(`DELETE FROM recording_imports`).run();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  warn.mockClear();
  let listened = 0;
  const refused = await labelSpeakers(db, env(async () => { listened += 1; return TWO_VOICES; }), meeting, await lines());
  // The model was heard and nothing threw: the guard, not an error, kept the labels out.
  expect(listened).toBe(1);
  expect(warn).not.toHaveBeenCalled();
  expect((await lines()).map((line) => line.speakerId)).toEqual([null, null, null]);
  expect(refused.map((line) => line.speakerId)).toEqual([null, null, null]);
});
