/// <reference types="vite/client" />
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler, insertDeviceActor, insertMeeting, insertUser, requestBody, resetTables, row, sha256, testEnv } from './support';
import { Route as RegenerateRoute } from '../../src/routes/api/meetings/$id/regenerate';
import { Route as SearchRoute } from '../../src/routes/api/search';
import { Route as CapturesRoute } from '../../src/routes/api/captures';
import { Route as CaptureRoute } from '../../src/routes/api/captures/$id';
import { Route as CaptureAudioRoute } from '../../src/routes/api/captures/$id/audio';
import { Route as DeviceCapturesRoute } from '../../src/routes/api/devices/captures/index';
import { Route as DeviceCaptureRoute } from '../../src/routes/api/devices/captures/$id';
import { Route as TemplatesRoute } from '../../src/routes/api/templates';
import { Route as McpTokensRoute } from '../../src/routes/api/mcp-tokens';
import { TEMPLATE_LIMIT } from '../../src/db/repo/templates';
import * as capturesRepo from '../../src/db/repo/captures';

const cfOverride = vi.hoisted(() => ({ extra: null as Record<string, unknown> | null }));
vi.mock('../../src/server/cloudflare-context', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/server/cloudflare-context')>();
  return {
    ...original,
    getCloudflareContext: () => {
      const ctx = original.getCloudflareContext();
      return cfOverride.extra ? { ...ctx, env: { ...ctx.env, ...cfOverride.extra } } : ctx;
    },
  };
});
const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/db/repo/captures', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/db/repo/captures')>();
  return { ...original, create: vi.fn(original.create), getByClientId: vi.fn(original.getByClientId) };
});
const summarizer = vi.hoisted(() => ({
  inputs: [] as { transcript: string; speakers?: string; contextBlurb?: string }[],
  /** Runs while the model is "generating", to change the world under the request. */
  during: null as (() => Promise<void>) | null,
}));
const queued = vi.hoisted(() => ({ messages: [] as { kind: string; meetingId?: string }[], fail: false }));
vi.mock('../../src/server/queue', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueue: async (message: { kind: string; meetingId?: string }) => {
    if (queued.fail) throw new Error('queue unavailable');
    queued.messages.push(message);
  },
}));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));
vi.mock('../../src/lib/ai/summarize', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  summarizeMeeting: async (input: { transcript: string; speakers?: string; contextBlurb?: string }) => {
    summarizer.inputs.push(input);
    await summarizer.during?.();
    return {
    title: 'Regenerated',
    description: '',
    tldr: 'Regenerated brief',
    decisions: [],
    actionItems: [],
    followUps: [],
    openQuestions: [],
    topics: [],
    mentions: [],
    };
  },
}));
vi.mock('../../src/lib/vision', () => ({
  isSupportedImageType: () => true,
  extractVisualText: async () => ({ empty: false, text: 'Text on screen' }),
}));
vi.mock('../../src/lib/transcription/transcribe-file', () => ({
  transcribeAudioFile: async () => ({ text: 'Words from the video' }),
}));

const USER = 'user_fixes';
const OTHER = 'user_fixes_other';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

const call = (route: { options: unknown }, method: string, url: string, init: RequestInit = {}, params: Record<string, string> = {}) =>
  handler(route, method)({ request: new Request(`https://eavesy.test${url}`, { method, ...init }), params });

const jsonInit = (body: unknown): RequestInit => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await testEnv.DB.prepare('DELETE FROM rate_limits').run().catch(() => undefined);
  await resetTables(
    'embeddings',
    'transcript_segments',
    'summaries',
    'user_notes',
    'captures',
    'prompt_templates',
    'mcp_tokens',
    'activity_log',
    'meetings',
    'device_tokens',
    'devices',
    'users',
  );
  await insertUser(USER);
  await insertUser(OTHER);
  actor.userId = USER;
  summarizer.inputs.length = 0;
  summarizer.during = null;
  queued.messages.length = 0;
  queued.fail = false;
  cfOverride.extra = null;
});

async function addSegment(meetingId: string, text: string) {
  await testEnv.DB.prepare(
    `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, text, is_final, is_edited)
     VALUES (?, ?, 0, 1000, ?, 1, 0)`,
  ).bind(`line_${meetingId}`, meetingId, text).run();
}

describe('regenerate', () => {
  it.each(['recording', 'uploading', 'processing'])('refuses a %s meeting and leaves its status alone', async (status) => {
    await insertMeeting({ id: 'meet_live', userId: USER, status });
    await addSegment('meet_live', 'Partial words');
    const response = await call(RegenerateRoute, 'POST', '/api/meetings/meet_live/regenerate', jsonInit({}), { id: 'meet_live' });
    expect(response.status).toBe(409);
    expect(await row('SELECT status FROM meetings WHERE id = ?', 'meet_live')).toEqual({ status });
    expect(await row('SELECT id FROM summaries WHERE meeting_id = ?', 'meet_live')).toBeNull();
    // Refused before the quota is spent.
    expect(await row("SELECT count(*) AS n FROM rate_limits WHERE key LIKE '%regenerate%'")).toMatchObject({ n: 0 });
  });

  it('rewrites a complete meeting and brings a failed one back to complete, then queues what follows a brief', async () => {
    await insertMeeting({ id: 'meet_done', userId: USER, status: 'complete' });
    await insertMeeting({ id: 'meet_failed', userId: USER, status: 'failed' });
    await addSegment('meet_done', 'Final words');
    await addSegment('meet_failed', 'Final words');
    for (const id of ['meet_done', 'meet_failed']) {
      const response = await call(RegenerateRoute, 'POST', `/api/meetings/${id}/regenerate`, jsonInit({}), { id });
      expect(response.status).toBe(200);
      expect(await row('SELECT status, title FROM meetings WHERE id = ?', id)).toEqual({ status: 'complete', title: 'Regenerated' });
      // A failed meeting never had an embedding; a rewritten brief changes the
      // one a complete meeting has. Both get re-indexed and their agent
      // transcript rebuilt, as after the pipeline's own brief.
      expect(queued.messages.filter((m) => m.meetingId === id).map((m) => m.kind)).toEqual(['embed', 'agent-transcript']);
      expect(await row('SELECT generated_by_model, template_id FROM summaries WHERE meeting_id = ?', id)).toEqual({
        generated_by_model: 'claude-sonnet-5-5',
        template_id: 'standard',
      });
    }
    // One row per meeting however many times it is regenerated.
    expect(await row("SELECT count(*) AS n FROM summaries WHERE meeting_id = 'meet_done'")).toEqual({ n: 1 });
    await call(RegenerateRoute, 'POST', '/api/meetings/meet_done/regenerate', jsonInit({ format: 'standard' }), { id: 'meet_done' });
    expect(await row("SELECT count(*) AS n FROM summaries WHERE meeting_id = 'meet_done'")).toEqual({ n: 1 });
  });

  it('leaves a meeting that went back into processing to the pipeline', async () => {
    await insertMeeting({ id: 'meet_back', userId: USER, status: 'complete' });
    await addSegment('meet_back', 'Final words');
    summarizer.during = async () => {
      await testEnv.DB.prepare("UPDATE meetings SET status = 'processing' WHERE id = 'meet_back'").run();
    };
    const response = await call(RegenerateRoute, 'POST', '/api/meetings/meet_back/regenerate', jsonInit({}), { id: 'meet_back' });
    expect(response.status).toBe(409);
    expect(await row('SELECT status, title FROM meetings WHERE id = ?', 'meet_back')).toMatchObject({ status: 'processing' });
    expect(await row('SELECT id FROM summaries WHERE meeting_id = ?', 'meet_back')).toBeNull();
    expect(queued.messages).toEqual([]);
  });

  it('keeps the new brief when the follow-up jobs cannot be queued', async () => {
    await insertMeeting({ id: 'meet_q', userId: USER, status: 'complete' });
    await addSegment('meet_q', 'Final words');
    queued.fail = true;
    const response = await call(RegenerateRoute, 'POST', '/api/meetings/meet_q/regenerate', jsonInit({}), { id: 'meet_q' });
    expect(response.status).toBe(200);
    expect(await row('SELECT tldr FROM summaries WHERE meeting_id = ?', 'meet_q')).toEqual({ tldr: 'Regenerated brief' });
  });

  it('summarizes the transcript the pipeline would, with its speakers named', async () => {
    await insertMeeting({ id: 'meet_two', userId: USER, status: 'complete' });
    await testEnv.DB.prepare("UPDATE meetings SET speaker_names_json = ? WHERE id = 'meet_two'").bind(JSON.stringify({ you: 'Ada', them: 'Grace' })).run();
    await testEnv.DB.prepare(
      `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, text, speaker_id, is_final, is_edited)
       VALUES ('l1', 'meet_two', 0, 1000, 'Shall we ship it', 'you', 1, 0), ('l2', 'meet_two', 1000, 2000, 'Yes, on Friday', 'them', 1, 0)`,
    ).run();
    const response = await call(RegenerateRoute, 'POST', '/api/meetings/meet_two/regenerate', jsonInit({}), { id: 'meet_two' });
    expect(response.status).toBe(200);
    const input = summarizer.inputs.at(-1)!;
    expect(input.transcript).toBe('Ada: Shall we ship it\nGrace: Yes, on Friday');
    expect(input.speakers).toContain('"Ada" is the person who recorded the meeting');

    // A transcript the user rewrote by hand is sent as is, with no speaker claim.
    await testEnv.DB.prepare("UPDATE meetings SET transcript_override_md = 'My own words' WHERE id = 'meet_two'").run();
    await call(RegenerateRoute, 'POST', '/api/meetings/meet_two/regenerate', jsonInit({}), { id: 'meet_two' });
    expect(summarizer.inputs.at(-1)).toMatchObject({ transcript: 'My own words', speakers: undefined });
  });
});

describe('search', () => {
  it('matches % and _ literally and survives a bad limit', async () => {
    await insertMeeting({ id: 'meet_pct', userId: USER, status: 'complete' });
    await insertMeeting({ id: 'meet_plain', userId: USER, status: 'complete' });
    await testEnv.DB.prepare("UPDATE meetings SET title = 'Budget 100% approved' WHERE id = 'meet_pct'").run();
    await testEnv.DB.prepare("UPDATE meetings SET title = 'Budget review' WHERE id = 'meet_plain'").run();

    const pct = await call(SearchRoute, 'GET', `/api/search?q=${encodeURIComponent('100%')}`);
    expect(pct.status).toBe(200);
    const pctItems = ((await pct.json()) as { items: { meeting: { id: string } }[] }).items.map((i) => i.meeting.id);
    expect(pctItems).toEqual(['meet_pct']);

    // Nothing typed is a wildcard or an operator: these are words like any other, and no title has them.
    const found = async (q: string) => {
      const response = await call(SearchRoute, 'GET', `/api/search?q=${encodeURIComponent(q)}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as { items: { meeting: { id: string } }[] }).items.map((i) => i.meeting.id);
    };
    expect(await found('Bud%')).toEqual([]);
    expect(await found('B_dget')).toEqual([]);
    expect(await found('Bud*')).toEqual([]);
    // A column filter and an OR typed in are words: "approved" is found, "zzz" is not required to be a title.
    expect(await found('title:zzz OR approved"')).toEqual(['meet_pct']);

    for (const limit of ['-1', '0', 'abc']) {
      const response = await call(SearchRoute, 'GET', `/api/search?q=Budget&limit=${limit}`);
      expect(response.status).toBe(200);
      expect(((await response.json()) as { items: unknown[] }).items).toHaveLength(2);
    }

    await insertMeeting({ id: 'meet_seg_only', userId: USER, status: 'complete' });
    await testEnv.DB.prepare("UPDATE meetings SET title = 'Weekly Sync' WHERE id = 'meet_seg_only'").run();
    await testEnv.DB.prepare("INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, speaker_id, text) VALUES ('seg_search', 'meet_seg_only', 0, 1000, 'you', 'Platform rebuild cutover checklist')").run();
    const segRes = await call(SearchRoute, 'GET', `/api/search?q=${encodeURIComponent('platform rebuild')}&limit=1`);
    expect(segRes.status).toBe(200);
    expect(((await segRes.json()) as { items: { meeting: { id: string } }[] }).items.map((i) => i.meeting.id)).toEqual(['meet_seg_only']);

    await insertMeeting({ id: 'meet_decision', userId: USER, status: 'complete' });
    await testEnv.DB.prepare(
      "INSERT INTO summaries (id, meeting_id, tldr, decisions_json, topics_json, generated_by_model, generated_at) VALUES ('sum_dec', 'meet_decision', 'Short sync', ?, ?, 'claude-sonnet-5-5', ?)",
    ).bind(JSON.stringify([{ text: 'Adopt GraphQL federation for leads' }]), JSON.stringify(['leads-federation']), Date.now()).run();
    const decRes = await call(SearchRoute, 'GET', `/api/search?q=${encodeURIComponent('GraphQL federation')}&limit=5`);
    expect(decRes.status).toBe(200);
    expect(((await decRes.json()) as { items: { meeting: { id: string } }[] }).items.map((i) => i.meeting.id)).toContain('meet_decision');

    // Hybrid ranking: a strong match by meaning comes before recordings that only share a word with the question.
    await insertMeeting({ id: 'meet_sem_top', userId: USER, status: 'complete' });
    await testEnv.DB.prepare("UPDATE meetings SET title = 'Architecture Brainstorm', started_at = ? WHERE id = 'meet_sem_top'").bind(Date.now() - 10_000).run();
    await insertMeeting({ id: 'meet_lex_strong', userId: USER, status: 'complete' });
    await testEnv.DB.prepare("UPDATE meetings SET title = 'Latency Budget Latency', started_at = ? WHERE id = 'meet_lex_strong'").bind(Date.now()).run();
    await insertMeeting({ id: 'meet_lex_weak', userId: USER, status: 'complete' });
    await testEnv.DB.prepare("UPDATE meetings SET title = 'Notes mentioning latency once', started_at = ? WHERE id = 'meet_lex_weak'").bind(Date.now() - 5_000).run();
    await testEnv.DB.prepare(
      "INSERT INTO embeddings (id, user_id, source_type, source_id, chunk_idx, content_excerpt, created_at) VALUES ('meet_sem_top__0', ?, 'meeting', 'meet_sem_top', 0, 'Cutting p99 tail response times.', ?)",
    ).bind(USER, Date.now()).run();
    cfOverride.extra = {
      AI: { run: async () => ({ data: [new Array(1024).fill(0.1)] }) },
      VECTORIZE: {
        query: async () => ({
          count: 1,
          matches: [
            { id: 'meet_sem_top__0', score: 0.92, metadata: { userId: USER, sourceType: 'meeting', sourceId: 'meet_sem_top' } },
          ],
        }),
      },
    };
    const hybridRes = await call(SearchRoute, 'GET', `/api/search?q=${encodeURIComponent('how slow is the latency at the tail')}&limit=2`);
    expect(hybridRes.status).toBe(200);
    const hybridIds = ((await hybridRes.json()) as { items: { meeting: { id: string } }[] }).items.map((i) => i.meeting.id);
    expect(hybridIds).toContain('meet_lex_strong');
    expect(hybridIds).toContain('meet_sem_top');
    expect(hybridIds).not.toContain('meet_lex_weak');
  });
});

describe('captures', () => {
  async function insertCapture(id: string, createdAt: number) {
    await testEnv.DB.prepare(
      `INSERT INTO captures (id, user_id, kind, capture_mode, title, r2_key, content_type, bytes, created_at, updated_at)
       VALUES (?, ?, 'image', 'screenshot', ?, ?, 'image/png', 3, ?, ?)`,
    ).bind(id, USER, id, `users/${USER}/captures/${id}.png`, createdAt, createdAt).run();
  }

  it('clamps the limit and pages back with before', async () => {
    await insertCapture('cap_1', 1000);
    await insertCapture('cap_2', 2000);
    await insertCapture('cap_3', 3000);
    const all = (await (await call(CapturesRoute, 'GET', '/api/captures?limit=-1')).json()) as { items: { id: string }[] };
    expect(all.items.map((c) => c.id)).toEqual(['cap_3', 'cap_2', 'cap_1']);

    const first = (await (await call(CapturesRoute, 'GET', '/api/captures?limit=2')).json()) as { items: { id: string }[]; nextBefore: number };
    expect(first.items.map((c) => c.id)).toEqual(['cap_3', 'cap_2']);
    const older = (await (await call(CapturesRoute, 'GET', `/api/captures?limit=2&before=${first.nextBefore}`)).json()) as { items: { id: string }[] };
    expect(older.items.map((c) => c.id)).toEqual(['cap_1']);
  });

  it('stores a raw-body screenshot under its own id and returns only public fields', async () => {
    const response = await call(CapturesRoute, 'POST', '/api/captures', {
      headers: {
        'content-type': 'image/png',
        'content-length': String(PNG.byteLength),
        'x-capture-mode': 'screenshot',
        'x-title': encodeURIComponent('Screenshot — 22 Oct 2026, 09:15'),
      },
      body: requestBody(PNG),
    });
    expect(response.status).toBe(200);
    const { id } = (await response.json()) as { id: string };
    expect(await row('SELECT r2_key, title, transcript, transcript_status FROM captures WHERE id = ?', id)).toEqual({
      r2_key: `users/${USER}/captures/${id}.png`,
      title: 'Screenshot — 22 Oct 2026, 09:15',
      transcript: 'Text on screen',
      transcript_status: 'complete',
    });
    const stored = await testEnv.AUDIO_BUCKET.get(`users/${USER}/captures/${id}.png`);
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(PNG);

    const detail = (await (await call(CaptureRoute, 'GET', `/api/captures/${id}`, {}, { id })).json()) as Record<string, unknown>;
    expect(detail.id).toBe(id);
    expect(detail.url).toContain(id);
    for (const hidden of ['r2Key', 'deviceId', 'clientCaptureId', 'userId']) expect(detail).not.toHaveProperty(hidden);
  });

  it('refuses a bad mode or oversize upload before spending quota', async () => {
    const badMode = await call(CapturesRoute, 'POST', '/api/captures', {
      headers: { 'content-type': 'image/png', 'content-length': '8', 'x-capture-mode': 'audio' },
      body: requestBody(PNG),
    });
    expect(badMode.status).toBe(400);
    const tooBig = await call(CapturesRoute, 'POST', '/api/captures', {
      headers: { 'content-type': 'video/webm', 'content-length': String(200 * 1024 * 1024), 'x-capture-mode': 'screen' },
      body: requestBody(PNG),
    });
    expect(tooBig.status).toBe(413);
    expect(await row("SELECT count(*) AS n FROM rate_limits WHERE key LIKE '%capture%'")).toMatchObject({ n: 0 });
  });

  it('transcribes a video capture’s audio once, for its owner only', async () => {
    const video = await call(CapturesRoute, 'POST', '/api/captures', {
      headers: { 'content-type': 'video/webm', 'content-length': String(PNG.byteLength), 'x-capture-mode': 'screen', 'x-duration-ms': '4000' },
      body: requestBody(PNG),
    });
    expect(video.status).toBe(200);
    const { id } = (await video.json()) as { id: string };
    expect(await row('SELECT kind, duration_sec, transcript_status FROM captures WHERE id = ?', id)).toEqual({
      kind: 'video',
      duration_sec: 4,
      transcript_status: 'none',
    });

    const audio = () => ({ headers: { 'content-type': 'audio/webm' }, body: requestBody(PNG) });
    actor.userId = OTHER;
    expect((await call(CaptureAudioRoute, 'POST', `/api/captures/${id}/audio`, audio(), { id })).status).toBe(404);
    actor.userId = USER;
    expect((await call(CaptureAudioRoute, 'POST', `/api/captures/${id}/audio`, audio(), { id })).status).toBe(200);
    expect(await row('SELECT transcript, transcript_status FROM captures WHERE id = ?', id)).toEqual({
      transcript: 'Words from the video',
      transcript_status: 'complete',
    });
    expect((await call(CaptureAudioRoute, 'POST', `/api/captures/${id}/audio`, audio(), { id })).status).toBe(409);
  });

  it('names a synced Mac image’s R2 object after the capture id', async () => {
    const token = await insertDeviceActor('user_mac', 'device_mac');
    const response = await call(DeviceCapturesRoute, 'POST', '/api/devices/captures', {
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'image/png',
        'content-length': String(PNG.byteLength),
        'x-client-capture-id': crypto.randomUUID(),
      },
      body: requestBody(PNG),
    });
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    expect(await row('SELECT r2_key FROM captures WHERE id = ?', id)).toEqual({ r2_key: `users/user_mac/captures/${id}.png` });
  });

  it('counts only Mac uploads that stored a capture against the daily quota', async () => {
    const token = await insertDeviceActor('user_quota', 'device_quota');
    const upload = (length: number) => call(DeviceCapturesRoute, 'POST', '/api/devices/captures', {
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'image/png',
        'content-length': String(length),
        'x-client-capture-id': crypto.randomUUID(),
      },
      body: requestBody(PNG),
    });
    const used = async () => (await row<{ n: number }>("SELECT coalesce(sum(count), 0) AS n FROM rate_limits WHERE key LIKE 'budget:user:capture-sync:user_quota:%'"))!.n;
    // Cut short: the body is shorter than it said, so nothing is stored.
    expect((await upload(PNG.byteLength + 10)).status).toBe(400);
    expect(await used()).toBe(0);
    expect((await upload(PNG.byteLength)).status).toBe(201);
    expect(await used()).toBe(1);
    // No object is left behind by the cut-short upload.
    expect((await testEnv.AUDIO_BUCKET.list({ prefix: 'users/user_quota/' })).objects).toHaveLength(1);
  });

  it('counts a capture once however many of its uploads race', async () => {
    const token = await insertDeviceActor('user_race', 'device_race');
    const clientId = crypto.randomUUID();
    const upload = () => call(DeviceCapturesRoute, 'POST', '/api/devices/captures', {
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'image/png',
        'content-length': String(PNG.byteLength),
        'x-client-capture-id': clientId,
      },
      body: requestBody(PNG),
    });
    const responses = await Promise.all([upload(), upload(), upload()]);
    expect(responses.every((response) => response.status === 201 || response.status === 200)).toBe(true);
    expect(await row("SELECT count(*) AS n FROM captures WHERE user_id = 'user_race'")).toEqual({ n: 1 });
    expect(await row("SELECT coalesce(sum(count), 0) AS n FROM rate_limits WHERE key LIKE 'budget:user:capture-sync:user_race:%'")).toEqual({ n: 1 });
  });

  const captureUpload = (token: string, clientId: string) => call(DeviceCapturesRoute, 'POST', '/api/devices/captures', {
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'image/png',
      'content-length': String(PNG.byteLength),
      'x-client-capture-id': clientId,
    },
    body: requestBody(PNG),
  });
  const captureQuotaUsed = async (userId: string) =>
    (await row<{ n: number }>(`SELECT coalesce(sum(count), 0) AS n FROM rate_limits WHERE key LIKE 'budget:user:capture-sync:${userId}:%'`))?.n;

  it('refunds and cleans up an upload that loses the insert race', async () => {
    const token = await insertDeviceActor('user_lost', 'device_lost');
    const clientId = crypto.randomUUID();
    expect((await captureUpload(token, clientId)).status).toBe(201);
    // The second upload misses the first one's row in its early check, as it
    // would when both pass that check together, so its insert collides.
    vi.mocked(capturesRepo.getByClientId).mockResolvedValueOnce(null);
    const second = await captureUpload(token, clientId);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ idempotent: true });
    expect(await captureQuotaUsed('user_lost')).toBe(1);
    expect((await testEnv.AUDIO_BUCKET.list({ prefix: 'users/user_lost/' })).objects).toHaveLength(1);
  });

  it('keeps a capture whose row was written before the error', async () => {
    const token = await insertDeviceActor('user_reply', 'device_reply');
    const original = await vi.importActual<typeof import('../../src/db/repo/captures')>('../../src/db/repo/captures');
    vi.mocked(capturesRepo.create).mockImplementationOnce(async (...args) => {
      await original.create(...args);
      throw new Error('reply lost');
    });
    const response = await captureUpload(token, crypto.randomUUID());
    expect(response.status).toBe(201);
    expect(await row("SELECT count(*) AS n FROM captures WHERE user_id = 'user_reply'")).toEqual({ n: 1 });
    expect(await captureQuotaUsed('user_reply')).toBe(1);
    expect((await testEnv.AUDIO_BUCKET.list({ prefix: 'users/user_reply/' })).objects).toHaveLength(1);
  });

  it('shares a note from one Mac with the user’s other Macs, and lists it in the web library', async () => {
    const fromMac = await insertDeviceActor('user_notes', 'device_notes_a');
    const otherMac = 'eavesy_device_user_notes_b';
    const now = Date.now();
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO devices (id, user_id, name, platform, root_folder_path, last_seen_at, created_at)
         VALUES ('device_notes_b', 'user_notes', 'Other Mac', 'macos', '/tmp/Eavesy', ?, ?)`,
      ).bind(now, now),
      testEnv.DB.prepare(
        `INSERT INTO device_tokens (id, user_id, device_id, token_hash, name, created_at)
         VALUES ('token_notes_b', 'user_notes', 'device_notes_b', ?, 'Other Mac', ?)`,
      ).bind(await sha256(otherMac), now),
    ]);
    const note = new TextEncoder().encode('# Groceries\n\n- oat milk ☕️');
    const upload = (length: number) => call(DeviceCapturesRoute, 'POST', '/api/devices/captures', {
      headers: {
        authorization: `Bearer ${fromMac}`,
        'content-type': 'text/markdown; charset=utf-8',
        'content-length': String(length),
        'x-client-capture-id': crypto.randomUUID(),
        'x-title': 'Groceries',
      },
      body: requestBody(note),
    });

    expect((await upload(1024 * 1024 + 1)).status).toBe(413);
    for (const contentType of ['constructor', '__proto__', 'tostring']) {
      const odd = await call(DeviceCapturesRoute, 'POST', '/api/devices/captures', {
        headers: {
          authorization: `Bearer ${fromMac}`,
          'content-type': contentType,
          'content-length': String(note.byteLength),
          'x-client-capture-id': crypto.randomUUID(),
        },
        body: requestBody(note),
      });
      expect(odd.status).toBe(415);
    }
    const created = await upload(note.byteLength);
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect(await row('SELECT kind, capture_mode, title, r2_key, transcript, transcript_status FROM captures WHERE id = ?', id)).toEqual({
      kind: 'note',
      capture_mode: 'note',
      title: 'Groceries',
      r2_key: `users/user_notes/captures/${id}.md`,
      // Kept on the row so search and MCP can read it.
      transcript: '# Groceries\n\n- oat milk ☕️',
      transcript_status: 'complete',
    });
    // A body shorter or longer than it said is refused, not stored cut short.
    expect((await upload(note.byteLength + 5)).status).toBe(400);
    expect((await upload(note.byteLength - 1)).status).toBe(400);

    const listed = async (token: string) => {
      const response = await call(DeviceCapturesRoute, 'GET', '/api/devices/captures', { headers: { authorization: `Bearer ${token}` } });
      return ((await response.json()) as { items: { id: string; kind: string; contentType: string }[] }).items;
    };
    // The list leaves a note's text out: the Mac downloads it anyway.
    expect(await listed(otherMac)).toEqual([expect.objectContaining({ id, kind: 'note', contentType: 'text/markdown', transcript: null })]);
    expect(await listed(fromMac)).toEqual([]);

    const downloaded = await call(DeviceCaptureRoute, 'GET', `/api/devices/captures/${id}`, { headers: { authorization: `Bearer ${otherMac}` } }, { id });
    expect(downloaded.status).toBe(200);
    expect(new TextDecoder().decode(await downloaded.arrayBuffer())).toBe('# Groceries\n\n- oat milk ☕️');

    actor.userId = 'user_notes';
    const web = await call(CapturesRoute, 'GET', '/api/captures');
    // The web library shows notes too, with their opening lines in place of the whole text.
    expect(((await web.json()) as { items: unknown[] }).items).toEqual([
      expect.objectContaining({ id, kind: 'note', title: 'Groceries', folderId: null, excerpt: '# Groceries\n\n- oat milk ☕️' }),
    ]);

    // The note is edited on the web: its text moves, and the Mac that reads it next gets the new words.
    const edit = (body: unknown) => call(CaptureRoute, 'PATCH', `/api/captures/${id}`, jsonInit(body), { id });
    const opened = (await (await call(CaptureRoute, 'GET', `/api/captures/${id}`, {}, { id })).json()) as { updatedAt: number };
    const edited = '# Groceries\n\n- oat milk ☕️\n- [ ] bread';
    const saved = await edit({ text: edited, ifUpdatedAt: opened.updatedAt });
    expect(saved.status).toBe(200);
    const { updatedAt } = (await saved.json()) as { updatedAt: number };
    expect(updatedAt).toBeGreaterThan(opened.updatedAt);
    const after = (await row('SELECT transcript, r2_key, bytes FROM captures WHERE id = ?', id)) as { transcript: string; r2_key: string; bytes: number };
    expect(after.transcript).toBe(edited);
    expect(after.bytes).toBe(new TextEncoder().encode(edited).byteLength);
    expect(after.r2_key).not.toBe(`users/user_notes/captures/${id}.md`);
    const pulled = await call(DeviceCaptureRoute, 'GET', `/api/devices/captures/${id}`, { headers: { authorization: `Bearer ${otherMac}` } }, { id });
    expect(new TextDecoder().decode(await pulled.arrayBuffer())).toBe(edited);
    // An editor that opened the note before that change does not overwrite it.
    expect((await edit({ text: 'stale', ifUpdatedAt: opened.updatedAt })).status).toBe(409);
    expect((await edit({ text: '   ' })).status).toBe(400);
    expect(((await row('SELECT transcript FROM captures WHERE id = ?', id)) as { transcript: string }).transcript).toBe(edited);
    // Someone else's note is not there to edit.
    actor.userId = USER;
    expect((await edit({ text: 'theirs' })).status).toBe(404);
  });

  it('saves a note written in the web app, files it only under a project the user can use, and hands it to their Macs', async () => {
    const mac = await insertDeviceActor('user_writer', 'device_writer');
    actor.userId = 'user_writer';
    await testEnv.DB.batch([
      testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('fld_writer', 'user_writer', 'Repackify', 1, 1)`),
      testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('fld_not_mine', ?, 'Theirs', 1, 1)`).bind(USER),
    ]);
    const post = (body: unknown) => call(CapturesRoute, 'POST', '/api/captures', jsonInit(body));
    const text = '# Pasted plan\n\n- [ ] one\n- [ ] two\n';

    const made = await post({ text, folderId: 'fld_writer' });
    expect(made.status).toBe(201);
    const { id, title } = (await made.json()) as { id: string; title: string };
    expect(title).toBe('Pasted plan');
    expect(await row('SELECT kind, capture_mode, source, title, transcript, folder_id, app_name, saved_by_connection_id, device_id, r2_key FROM captures WHERE id = ?', id)).toEqual({
      kind: 'note',
      capture_mode: 'note',
      source: 'web',
      title: 'Pasted plan',
      transcript: text,
      folder_id: 'fld_writer',
      // Written by the user: no assistant is named on it, so no connection can change it.
      app_name: null,
      saved_by_connection_id: null,
      device_id: null,
      r2_key: `users/user_writer/captures/${id}.md`,
    });
    expect(await (await testEnv.AUDIO_BUCKET.get(`users/user_writer/captures/${id}.md`))?.text()).toBe(text);
    // It is in the web library, and the user's Mac is offered it.
    const listed = ((await (await call(CapturesRoute, 'GET', '/api/captures')).json()) as { items: { id: string }[] }).items;
    expect(listed.map((item) => item.id)).toContain(id);
    const offered = await call(DeviceCapturesRoute, 'GET', '/api/devices/captures', { headers: { authorization: `Bearer ${mac}` } });
    expect(((await offered.json()) as { items: { id: string; kind: string }[] }).items).toEqual([expect.objectContaining({ id, kind: 'note' })]);

    // A title of its own, and no project at all.
    const titled = (await (await post({ text: 'body', title: '  My   own title ' })).json()) as { id: string };
    expect(await row('SELECT title, folder_id FROM captures WHERE id = ?', titled.id)).toEqual({ title: 'My own title', folder_id: null });

    // Refused, and nothing stored: empty, too long, another user's project, a body that is not a note.
    const before = await row(`SELECT count(*) AS n FROM captures WHERE user_id = 'user_writer'`);
    expect((await post({ text: '   ' })).status).toBe(400);
    expect((await post({ text: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(400);
    expect((await post({ text: 'é'.repeat(600_000) })).status).toBe(413);
    expect((await post({ text: 'hi', folderId: 'fld_not_mine' })).status).toBe(404);
    expect((await post({ words: 'hi' })).status).toBe(400);
    expect(await row(`SELECT count(*) AS n FROM captures WHERE user_id = 'user_writer'`)).toEqual(before);
    expect((await testEnv.AUDIO_BUCKET.list({ prefix: 'users/user_writer/' })).objects).toHaveLength(2);
    // The projects this test added, which the shared reset does not clear.
    await testEnv.DB.batch([
      testEnv.DB.prepare(`DELETE FROM captures WHERE user_id = 'user_writer'`),
      testEnv.DB.prepare(`DELETE FROM folders WHERE id IN ('fld_writer', 'fld_not_mine')`),
    ]);
    actor.userId = USER;
  });

  it('names a quick note after its first line, and keeps a title someone chose', async () => {
    const mac = await insertDeviceActor('user_titles', 'device_titles');
    const clientId = crypto.randomUUID();
    const send = (method: 'POST' | 'PUT', text: string, title: string | null) => {
      const body = new TextEncoder().encode(text);
      return call(DeviceCapturesRoute, method, '/api/devices/captures', {
        headers: {
          authorization: `Bearer ${mac}`,
          'content-type': 'text/markdown; charset=utf-8',
          'content-length': String(body.byteLength),
          'x-client-capture-id': clientId,
          ...(title ? { 'x-title': title } : {}),
        },
        body: requestBody(body),
      });
    };
    const titleOf = async (id: string) => ((await row('SELECT title FROM captures WHERE id = ?', id)) as { title: string }).title;

    // The Mac calls every quick note "Note".
    const created = await send('POST', 'Repackify checkout audit\n\nTwo issues left.', 'Note');
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect(await titleOf(id)).toBe('Repackify checkout audit');

    // Edited on the Mac, which sends "Note" again: the title follows the new first line.
    expect((await send('PUT', 'Repackify checkout: done\n\nNo issues left.', 'Note')).status).toBe(200);
    expect(await titleOf(id)).toBe('Repackify checkout: done');

    // Renamed by hand in the web app, then edited on the Mac and on the web: the chosen title stays.
    actor.userId = 'user_titles';
    expect((await call(CaptureRoute, 'PATCH', `/api/captures/${id}`, jsonInit({ title: 'Checkout log' }), { id })).status).toBe(200);
    expect((await send('PUT', 'Something else entirely', 'Note')).status).toBe(200);
    expect(await titleOf(id)).toBe('Checkout log');
    expect((await call(CaptureRoute, 'PATCH', `/api/captures/${id}`, jsonInit({ text: 'And again' }), { id })).status).toBe(200);
    expect(await titleOf(id)).toBe('Checkout log');
    expect(((await row('SELECT transcript FROM captures WHERE id = ?', id)) as { transcript: string }).transcript).toBe('And again');
    actor.userId = USER;
  });
});

describe('templates', () => {
  it(`keeps at most ${TEMPLATE_LIMIT} per account`, async () => {
    const statements = Array.from({ length: TEMPLATE_LIMIT }, (_, i) =>
      testEnv.DB.prepare(
        `INSERT INTO prompt_templates (id, user_id, name, system_prompt, applies_to, sort_order) VALUES (?, ?, ?, 'Prompt', 'meeting', 0)`,
      ).bind(`tpl_${i}`, USER, `Template ${i}`),
    );
    await testEnv.DB.batch(statements);
    const body = { name: 'One more', systemPrompt: 'Prompt', appliesTo: 'meeting' };
    expect((await call(TemplatesRoute, 'POST', '/api/templates', jsonInit(body))).status).toBe(409);

    actor.userId = OTHER;
    const created = await call(TemplatesRoute, 'POST', '/api/templates', jsonInit(body));
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };
    expect(await row('SELECT user_id, name, is_default, sort_order FROM prompt_templates WHERE id = ?', id)).toEqual({
      user_id: OTHER,
      name: 'One more',
      is_default: 0,
      sort_order: 0,
    });
  });
});

describe('mcp tokens', () => {
  it('tells a bad request apart from a signed-out one', async () => {
    expect((await call(McpTokensRoute, 'POST', '/api/mcp-tokens', jsonInit({ name: '' }))).status).toBe(400);
    expect((await call(McpTokensRoute, 'DELETE', '/api/mcp-tokens', jsonInit({}))).status).toBe(400);
    actor.userId = null;
    expect((await call(McpTokensRoute, 'POST', '/api/mcp-tokens', jsonInit({ name: 'x' }))).status).toBe(401);
  });
});
