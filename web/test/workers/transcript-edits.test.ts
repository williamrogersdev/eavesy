/// <reference types="vite/client" />
import { applyD1Migrations } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema';
import { EDIT_REINDEX_RUNS_PER_DAY, handleEmbedMeeting } from '../../src/server/processing/embed';
import { EMBED_REFRESH_DELAY_SECONDS, REFRESH_DELAY_SECONDS } from '../../src/server/agent-transcript-refresh';
import { Route as LineRoute } from '../../src/routes/api/meetings/$id/lines/$lineId';
import { Route as MeetingRoute } from '../../src/routes/api/meetings/$id';
import { handler, insertMeeting, insertUser, resetTables, row, runtimeEnv, testEnv } from './support';

const actor = vi.hoisted(() => ({ userId: null as string | null }));
const queued = vi.hoisted(() => ({ messages: [] as { message: { kind: string; meetingId?: string; queuedAt?: number }; delaySeconds?: number }[] }));
vi.mock('../../src/server/queue', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueue: async (message: { kind: string; meetingId?: string; queuedAt?: number }, opts?: { delaySeconds?: number }) => {
    queued.messages.push({ message, delaySeconds: opts?.delaySeconds });
  },
}));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));
// waitUntil is a no-op outside a request; run the refresh inline instead.
vi.mock('cloudflare:workers', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  waitUntil: (promise: Promise<unknown>) => { pending.push(promise); },
}));
const pending = vi.hoisted(() => [] as Promise<unknown>[]);

const USER = 'user_edits';
const call = (route: { options: unknown }, method: string, url: string, body?: unknown, params: Record<string, string> = {}) =>
  handler(route, method)({
    request: new Request(`https://eavesy.test${url}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    params,
  });

async function settled() {
  await Promise.all(pending.splice(0));
}

async function addLine(meetingId: string, id: string, text: string, speakerId = 'you') {
  await testEnv.DB.prepare(
    `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, text, speaker_id, is_final, is_edited)
     VALUES (?, ?, 0, 1000, ?, ?, 1, 0)`,
  ).bind(id, meetingId, text, speakerId).run();
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetTables('embeddings', 'transcript_segments', 'meetings', 'users');
  await insertUser(USER);
  actor.userId = USER;
  queued.messages.length = 0;
  pending.length = 0;
});

describe('transcript edits keep the search index current', () => {
  it('a line edit queues a delayed re-embed next to the agent transcript rebuild', async () => {
    await insertMeeting({ id: 'meet_edit', userId: USER, status: 'complete' });
    await addLine('meet_edit', 'line_1', 'Ship it on friday');
    const before = Date.now();
    const response = await call(LineRoute, 'PATCH', '/api/meetings/meet_edit/lines/line_1', { text: 'Ship it on Friday' }, { id: 'meet_edit', lineId: 'line_1' });
    expect(response.status).toBe(200);
    await settled();
    expect(queued.messages).toEqual([
      { message: { kind: 'agent-transcript', meetingId: 'meet_edit', onlyIfMissing: true }, delaySeconds: REFRESH_DELAY_SECONDS },
      { message: { kind: 'embed', meetingId: 'meet_edit', queuedAt: expect.any(Number) }, delaySeconds: EMBED_REFRESH_DELAY_SECONDS },
    ]);
    expect(queued.messages[1].message.queuedAt).toBeGreaterThanOrEqual(before);
  });

  it('renaming a speaker re-embeds, since the embedded text carries the names; a folder move does not', async () => {
    await insertMeeting({ id: 'meet_names', userId: USER, status: 'complete' });
    await addLine('meet_names', 'line_1', 'Hello');
    expect((await call(MeetingRoute, 'PATCH', '/api/meetings/meet_names', { speakerNames: { you: 'Ada' } }, { id: 'meet_names' })).status).toBe(200);
    await settled();
    expect(queued.messages.map((q) => q.message.kind)).toEqual(['agent-transcript', 'embed']);

    queued.messages.length = 0;
    expect((await call(MeetingRoute, 'PATCH', '/api/meetings/meet_names', { folderId: null }, { id: 'meet_names' })).status).toBe(200);
    await settled();
    expect(queued.messages.map((q) => q.message.kind)).toEqual(['agent-transcript']);
  });

  it('an edit on a meeting that is not complete queues nothing', async () => {
    await insertMeeting({ id: 'meet_live', userId: USER, status: 'processing' });
    await addLine('meet_live', 'line_1', 'Hello');
    expect((await call(LineRoute, 'DELETE', '/api/meetings/meet_live/lines/line_1', undefined, { id: 'meet_live', lineId: 'line_1' })).status).toBe(200);
    await settled();
    expect(queued.messages).toEqual([]);
  });
});

describe('a burst of edits embeds once', () => {
  function env() {
    const vectorize = { deleteByIds: vi.fn(async () => undefined), upsert: vi.fn(async () => undefined) };
    const ai = { run: vi.fn(async (_model: string, input: unknown) => ({ data: (input as { text: string[] }).text.map(() => new Array(1024).fill(0.1)) })) };
    const base = runtimeEnv(undefined, ai);
    return { ...base, VECTORIZE: vectorize as unknown as typeof base.VECTORIZE, ai, vectorize };
  }

  it('skips a re-index queued before the meeting was last embedded, and runs one queued after', async () => {
    await insertMeeting({ id: 'meet_burst', userId: USER, status: 'complete' });
    await addLine('meet_burst', 'line_1', 'Some words to embed');
    const db = drizzle(testEnv.DB, { schema });
    const e = env();

    // The pipeline's own embed (no queuedAt) always runs.
    await handleEmbedMeeting('meet_burst', db, e);
    expect(e.ai.run).toHaveBeenCalledTimes(1);
    const embeddedAt = (await row<{ at: number }>('SELECT max(created_at) AS at FROM embeddings WHERE source_id = ?', 'meet_burst'))!.at;

    // Two edits from before that run each queued a re-index: both are moot now.
    await handleEmbedMeeting('meet_burst', db, e, { queuedAt: embeddedAt - 10 });
    await handleEmbedMeeting('meet_burst', db, e, { queuedAt: embeddedAt });
    expect(e.ai.run).toHaveBeenCalledTimes(1);

    // An edit after it needs a fresh pass.
    await handleEmbedMeeting('meet_burst', db, e, { queuedAt: embeddedAt + 1 });
    expect(e.ai.run).toHaveBeenCalledTimes(2);
    // Same chunks: replaced in place, nothing left over to delete.
    expect(e.vectorize.deleteByIds).not.toHaveBeenCalled();
    expect(e.vectorize.upsert).toHaveBeenCalledTimes(2);
  });

  it('retries a re-index whose vectors did not land', async () => {
    await insertMeeting({ id: 'meet_retry', userId: USER, status: 'complete' });
    await addLine('meet_retry', 'line_1', 'Some words to embed');
    const db = drizzle(testEnv.DB, { schema });
    const e = env();
    await handleEmbedMeeting('meet_retry', db, e);
    const queuedAt = Date.now() + 1;
    e.vectorize.upsert.mockRejectedValueOnce(new Error('vectorize down'));
    await expect(handleEmbedMeeting('meet_retry', db, e, { queuedAt })).rejects.toThrow('vectorize down');
    // The queue's retry carries the same queuedAt: it must run, not skip.
    await handleEmbedMeeting('meet_retry', db, e, { queuedAt });
    expect(e.vectorize.upsert).toHaveBeenCalledTimes(3);
    // The failed attempt gave its daily slot back.
    expect(await row<{ n: number }>("SELECT coalesce(sum(count), 0) AS n FROM rate_limits WHERE key LIKE 'embed-refresh:meet_retry:%'")).toEqual({ n: 1 });
  });

  it('a run that read older text does not overwrite a newer one', async () => {
    await insertMeeting({ id: 'meet_overlap', userId: USER, status: 'complete' });
    await addLine('meet_overlap', 'line_1', 'Some words to embed');
    const db = drizzle(testEnv.DB, { schema });
    const e = env();
    const embed = e.ai.run.getMockImplementation()!;
    // While the first run waits on the model, a newer run reads and writes.
    e.ai.run.mockImplementationOnce(async (model, input) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await handleEmbedMeeting('meet_overlap', db, e);
      return embed(model, input);
    });
    await handleEmbedMeeting('meet_overlap', db, e);
    expect(e.ai.run).toHaveBeenCalledTimes(2);
    expect(e.vectorize.upsert).toHaveBeenCalledTimes(1);
  });

  it('caps edit re-index runs per meeting per day', async () => {
    await insertMeeting({ id: 'meet_cap', userId: USER, status: 'complete' });
    await addLine('meet_cap', 'line_1', 'Some words to embed');
    const db = drizzle(testEnv.DB, { schema });
    const e = env();
    const day = Math.floor(Date.now() / 86_400_000);
    await testEnv.DB.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, ?, ?)')
      .bind(`embed-refresh:meet_cap:${day}`, EDIT_REINDEX_RUNS_PER_DAY, (day + 1) * 86_400_000).run();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await handleEmbedMeeting('meet_cap', db, e, { queuedAt: Date.now() });
    expect(e.ai.run).not.toHaveBeenCalled();
    // The pipeline's own embed is never capped.
    await handleEmbedMeeting('meet_cap', db, e);
    expect(e.ai.run).toHaveBeenCalledTimes(1);
  });

  it('re-embeds after an edit that landed while a run was embedding', async () => {
    await insertMeeting({ id: 'meet_race', userId: USER, status: 'complete' });
    await addLine('meet_race', 'line_1', 'Some words to embed');
    const db = drizzle(testEnv.DB, { schema });
    const e = env();
    let editAt = 0;
    const embed = e.ai.run.getMockImplementation()!;
    e.ai.run.mockImplementationOnce(async (model, input) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      editAt = Date.now(); // read already happened; the edit's re-index is queued now
      await new Promise((resolve) => setTimeout(resolve, 5));
      return embed(model, input);
    });
    await handleEmbedMeeting('meet_race', db, e);
    await handleEmbedMeeting('meet_race', db, e, { queuedAt: editAt });
    expect(e.ai.run).toHaveBeenCalledTimes(2);
  });

  it('clears the index when every line is gone', async () => {
    await insertMeeting({ id: 'meet_empty', userId: USER, status: 'complete' });
    await addLine('meet_empty', 'line_1', 'Some words to embed');
    const db = drizzle(testEnv.DB, { schema });
    const e = env();
    await handleEmbedMeeting('meet_empty', db, e);
    await testEnv.DB.prepare("DELETE FROM transcript_segments WHERE meeting_id = 'meet_empty'").run();
    await handleEmbedMeeting('meet_empty', db, e, { queuedAt: Date.now() + 1 });
    expect(e.vectorize.deleteByIds).toHaveBeenCalledTimes(1);
    expect(await row('SELECT count(*) AS n FROM embeddings WHERE source_id = ?', 'meet_empty')).toEqual({ n: 0 });
  });

  it('never embeds private user_notes into shared embeddings', async () => {
    await insertMeeting({ id: 'meet_priv', userId: USER, status: 'complete' });
    await addLine('meet_priv', 'line_p', 'Public meeting discussion');
    await testEnv.DB.prepare("INSERT INTO user_notes (meeting_id, content_md, updated_at) VALUES ('meet_priv', 'PRIVATE_USER_NOTE_XYZ', ?)").bind(Date.now()).run();
    const db = drizzle(testEnv.DB, { schema });
    const e = env();
    await handleEmbedMeeting('meet_priv', db, e);
    const embeddedChunks = (e.ai.run.mock.calls[0]?.[1] as { text?: string[] } | undefined)?.text ?? [];
    expect(embeddedChunks.join('\n')).toContain('Public meeting discussion');
    expect(embeddedChunks.join('\n')).not.toContain('PRIVATE_USER_NOTE_XYZ');
    const excerptRow = await row<{ content_excerpt: string }>('SELECT content_excerpt FROM embeddings WHERE source_id = ?', 'meet_priv');
    expect(excerptRow?.content_excerpt).not.toContain('PRIVATE_USER_NOTE_XYZ');
  });
});
