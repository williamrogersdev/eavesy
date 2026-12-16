// What a note write leaves to happen afterwards must not be lost with the
// worker: a capture.created event that could not be queued goes out with the
// hourly sweep, and the old text object an edit failed to delete is swept up,
// never one a row still names. Synthetic users, tokens and notes only.
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { drizzle } from 'drizzle-orm/d1';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import * as schema from '../../src/db/schema';
import { pid } from '../../src/db/ids';
import * as capturesRepo from '../../src/db/repo/captures';
import { Route as McpTokensRoute } from '../../src/routes/api/mcp-tokens';
import { createNote } from '../../src/server/captures/create-note';
import { NOTE_OBJECT_GRACE_MS, sweepOrphanedNoteObjects } from '../../src/server/processing/cleanup';
import type { ProcessingEnv } from '../../src/server/processing/shared';
import { OUTBOX_SWEEP_AFTER_MS, sweepWebhookOutbox, type WebhookDelivery } from '../../src/server/webhooks';

interface TestEnv {
  DB: D1Database;
  AUDIO_BUCKET: R2Bucket;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
}
const testEnv = env as unknown as TestEnv;

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));

/** The queue every note write sends to: `down` makes each send fail, as a queue outage would. */
const queue = vi.hoisted(() => ({ down: false, sent: [] as unknown[] }));
const queueBinding = {
  send: async (message: unknown) => {
    if (queue.down) throw new Error('queue unavailable');
    queue.sent.push(message);
  },
};
vi.mock('../../src/server/cloudflare-context', async () => {
  const { env: base } = await import('cloudflare:workers');
  const withQueue = Object.create(base as object, {
    PROCESSING_QUEUE: {
      value: {
        send: async (message: unknown) => {
          if (queue.down) throw new Error('queue unavailable');
          queue.sent.push(message);
        },
      },
    },
  }) as unknown;
  return { getCloudflareContext: () => ({ env: withQueue }) };
});

type RouteHandler = (ctx: { request: Request; params: Record<string, string> }) => Promise<Response>;
const tokensRoute = (method: string) =>
  (McpTokensRoute.options as unknown as { server: { handlers: Record<string, RouteHandler> } }).server.handlers[method];

const USER = 'user_side_effects';
const ENDPOINT = 'whk_side_effects';
const workerEnv = () =>
  ({ DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, PROCESSING_QUEUE: queueBinding, AI: {}, VECTORIZE: {} }) as unknown as Parameters<
    typeof mcpWorker.fetch
  >[1];
const sweepEnv = () => ({ DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, PROCESSING_QUEUE: queueBinding }) as unknown as ProcessingEnv;

async function mint(): Promise<string> {
  const response = await tokensRoute('POST')({
    request: new Request('https://eavesy.test/api/mcp-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Claude', scopes: ['read', 'write'] }),
    }),
    params: {},
  });
  expect(response.status).toBe(201);
  return (await response.json<{ token: string }>()).token;
}

async function saveNote(token: string, text: string): Promise<{ id: string }> {
  const response = await mcpWorker.fetch(
    new Request('https://mcp.eavesy.com/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'save_note', arguments: { text } } }),
    }),
    workerEnv(),
  );
  const body = await response.json<{ result?: { isError?: boolean; content?: { text: string }[] } }>();
  expect(body.result?.isError).toBeFalsy();
  return JSON.parse(body.result?.content?.[0]?.text ?? 'null');
}

const outbox = async () =>
  (await testEnv.DB.prepare('SELECT id, type, user_id, data_json FROM webhook_outbox ORDER BY created_at').all<{
    id: string;
    type: string;
    user_id: string;
    data_json: string;
  }>()).results;
const deliveries = () => queue.sent.filter((message): message is WebhookDelivery => (message as WebhookDelivery).kind === 'deliver-webhook');

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  actor.userId = USER;
  queue.down = false;
  queue.sent = [];
  const now = Date.now();
  await testEnv.DB.batch([
    testEnv.DB.prepare('DELETE FROM webhook_outbox'),
    testEnv.DB.prepare('DELETE FROM webhook_endpoints'),
    testEnv.DB.prepare('DELETE FROM note_requests'),
    testEnv.DB.prepare('DELETE FROM captures'),
    testEnv.DB.prepare('DELETE FROM rate_limits'),
    testEnv.DB.prepare('DELETE FROM mcp_tokens'),
    testEnv.DB.prepare('DELETE FROM users WHERE id = ?').bind(USER),
  ]);
  await testEnv.DB.prepare(
    `INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at)
     VALUES (?, 'whisper', 'en', 0, ?, ?)`,
  )
    .bind(USER, now, now)
    .run();
  await testEnv.DB.prepare(
    `INSERT INTO webhook_endpoints (id, user_id, url, secret, events_json, created_at, updated_at)
     VALUES (?, ?, 'https://hooks.example.com/eavesy', 'whsec_c2lkZWVmZmVjdHM=', '["capture.created"]', ?, ?)`,
  )
    .bind(ENDPOINT, USER, now, now)
    .run();
});

describe('capture.created after a note is saved', () => {
  it('save_note queues it at once and leaves nothing in the outbox', async () => {
    const token = await mint();
    const saved = await saveNote(token, 'Synthetic note: queue is up.');

    expect(await outbox()).toEqual([]);
    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0]).toMatchObject({ endpointId: ENDPOINT, attempt: 1, event: { type: 'capture.created', data: { id: saved.id, kind: 'note' } } });
  });

  it('save_note whose first emit failed is delivered by the sweep, under the same event id', async () => {
    const token = await mint();
    queue.down = true;
    const saved = await saveNote(token, 'Synthetic note: queue is down.');

    // The note is saved, and its event waits in the outbox instead of being lost.
    expect(await testEnv.DB.prepare('SELECT count(*) n FROM captures WHERE id = ?').bind(saved.id).first('n')).toBe(1);
    const [waiting] = await outbox();
    expect(waiting).toMatchObject({ type: 'capture.created', user_id: USER });
    expect(JSON.parse(waiting.data_json)).toMatchObject({ id: saved.id, kind: 'note' });
    expect(deliveries()).toEqual([]);

    queue.down = false;
    // Too soon: the writer's own flush may still be under way.
    expect(await sweepWebhookOutbox(sweepEnv(), Date.now())).toMatchObject({ queued: 0 });
    expect(deliveries()).toEqual([]);

    expect(await sweepWebhookOutbox(sweepEnv(), Date.now() + OUTBOX_SWEEP_AFTER_MS + 1_000)).toMatchObject({ queued: 1, failed: 0 });
    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0]).toMatchObject({ endpointId: ENDPOINT, attempt: 1, event: { id: waiting.id, type: 'capture.created', data: { id: saved.id } } });
    expect(await outbox()).toEqual([]);

    // Nothing left: a second sweep sends nothing more.
    await sweepWebhookOutbox(sweepEnv(), Date.now() + OUTBOX_SWEEP_AFTER_MS + 2_000);
    expect(deliveries()).toHaveLength(1);
  });

  it('a sweep that still cannot queue keeps the event and counts the attempt', async () => {
    const token = await mint();
    queue.down = true;
    await saveNote(token, 'Synthetic note: queue stays down.');

    expect(await sweepWebhookOutbox(sweepEnv(), Date.now() + OUTBOX_SWEEP_AFTER_MS + 1_000)).toMatchObject({ queued: 0, failed: 1 });
    expect(await testEnv.DB.prepare('SELECT attempts FROM webhook_outbox').first('attempts')).toBe(1);

    queue.down = false;
    expect(await sweepWebhookOutbox(sweepEnv(), Date.now() + OUTBOX_SWEEP_AFTER_MS + 2_000)).toMatchObject({ queued: 1 });
    expect(await outbox()).toEqual([]);
  });

  it('drops events no sweep could queue for a week, more than one D1 statement can name at once', async () => {
    const old = Date.now() - 8 * 24 * 60 * 60 * 1_000;
    const rows = Array.from({ length: 150 }, (_, i) =>
      testEnv.DB.prepare(
        `INSERT INTO webhook_outbox (id, user_id, type, data_json, created_at) VALUES (?, ?, 'capture.created', '{}', ?)`,
      ).bind(`evt_old_${String(i).padStart(3, '0')}`, USER, old),
    );
    await testEnv.DB.batch(rows);
    expect(await sweepWebhookOutbox(sweepEnv(), Date.now())).toMatchObject({ dropped: 150, queued: 0 });
    expect(await outbox()).toEqual([]);
    expect(deliveries()).toEqual([]);
  });

  it('a note made in the web app takes the same path', async () => {
    queue.down = true;
    const made = await createNote({ userId: USER, text: 'Synthetic web note.' });
    expect(made.ok).toBe(true);
    const id = made.ok ? made.id : '';
    const [waiting] = await outbox();
    expect(JSON.parse(waiting.data_json)).toMatchObject({ id, kind: 'note' });

    queue.down = false;
    await sweepWebhookOutbox(sweepEnv(), Date.now() + OUTBOX_SWEEP_AFTER_MS + 1_000);
    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0]).toMatchObject({ event: { id: waiting.id, data: { id } } });
    expect(await outbox()).toEqual([]);
  });

  it('a web note whose emit works leaves nothing in the outbox', async () => {
    const made = await createNote({ userId: USER, text: 'Synthetic web note, queue up.' });
    expect(made.ok).toBe(true);
    expect(await outbox()).toEqual([]);
    expect(deliveries()).toHaveLength(1);
  });
});

describe('note objects an edit left behind', () => {
  const db = () => drizzle(testEnv.DB, { schema });
  const put = (key: string) => testEnv.AUDIO_BUCKET.put(key, 'synthetic', { httpMetadata: { contentType: 'text/markdown' } });
  const exists = async (key: string) => (await testEnv.AUDIO_BUCKET.head(key)) !== null;

  it('deletes old unnamed versions and keeps the one the row names, fresh ones, and anything not a note text', async () => {
    const noteId = pid('cap');
    const prefix = `users/${USER}/captures/${noteId}`;
    const keys = {
      original: `${prefix}.md`, // left behind by the first edit
      oldVersion: `${prefix}-${pid('v')}.md`, // left behind by a later edit
      current: `${prefix}-${pid('v')}.md`, // the one the row names
      thumbnail: `${prefix}.thumb.jpg`, // not note text
    };
    for (const key of Object.values(keys)) await put(key);
    await capturesRepo.create(db(), {
      id: noteId,
      userId: USER,
      kind: 'note',
      captureMode: 'note',
      title: 'Synthetic edited note',
      r2Key: keys.current,
      contentType: 'text/markdown',
      bytes: 9,
      transcript: 'synthetic',
      transcriptStatus: 'complete',
    });

    // An image capture's objects are never looked at.
    const imageId = pid('cap');
    const imageKey = `users/${USER}/captures/${imageId}.png`;
    await put(imageKey);
    await put(`users/${USER}/captures/${imageId}.md`);
    await capturesRepo.create(db(), {
      id: imageId,
      userId: USER,
      kind: 'image',
      captureMode: 'screenshot',
      title: 'Synthetic image',
      r2Key: imageKey,
      contentType: 'image/png',
      bytes: 9,
    });

    // Every object is fresh: an edit may be about to move the row onto any of them.
    expect(await sweepOrphanedNoteObjects(sweepEnv(), Date.now())).toMatchObject({ deleted: 0 });
    for (const key of Object.values(keys)) expect(await exists(key)).toBe(true);

    const later = Date.now() + NOTE_OBJECT_GRACE_MS + 60_000;
    expect(await sweepOrphanedNoteObjects(sweepEnv(), later)).toMatchObject({ deleted: 2 });
    expect(await exists(keys.original)).toBe(false);
    expect(await exists(keys.oldVersion)).toBe(false);
    expect(await exists(keys.current)).toBe(true);
    expect(await exists(keys.thumbnail)).toBe(true);
    expect(await exists(imageKey)).toBe(true);
    expect(await exists(`users/${USER}/captures/${imageId}.md`)).toBe(true);
  });

  it('keeps an object any row of the account names, even when the note itself points elsewhere', async () => {
    const noteId = pid('cap');
    const prefix = `users/${USER}/captures/${noteId}`;
    const shared = `${prefix}-${pid('v')}.md`;
    const current = `${prefix}-${pid('v')}.md`;
    await put(shared);
    await put(current);
    const base = { userId: USER, kind: 'note' as const, captureMode: 'note' as const, contentType: 'text/markdown', bytes: 9, title: 'Synthetic' };
    await capturesRepo.create(db(), { ...base, id: noteId, r2Key: current });
    // Another row naming the same object, as a copy would.
    await capturesRepo.create(db(), { ...base, id: pid('cap'), r2Key: shared });

    await sweepOrphanedNoteObjects(sweepEnv(), Date.now() + NOTE_OBJECT_GRACE_MS + 60_000);
    expect(await exists(shared)).toBe(true);
    expect(await exists(current)).toBe(true);
  });
});
