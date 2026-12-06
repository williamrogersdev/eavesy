import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Route as deleteRoute } from '../../src/routes/api/devices/sessions/$id';
import { Route as audioRoute } from '../../src/routes/api/devices/sessions/$id/audio';
import { handler, insertMeeting, insertUser, resetTables, row, testEnv } from './support';

async function segment(meetingId: string, idx: number, track: 'mixed' | 'mic' | 'system', bytes: Uint8Array) {
  const key = `users/user_phone/meetings/${meetingId}/segments/${idx}-${track}.m4a`;
  await testEnv.DB.prepare(
    `INSERT INTO meeting_segments (id, meeting_id, idx, track, r2_key, bytes, offset_ms, duration_ms, transcribe_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 60000, 'complete', ?)`,
  )
    .bind(`seg_${meetingId}_${idx}_${track}`, meetingId, idx, track, key, bytes.byteLength, idx * 60_000, Date.now())
    .run();
  await testEnv.AUDIO_BUCKET.put(key, bytes);
}

const actor = vi.hoisted(() => ({ userId: 'user_phone' }));
vi.mock('../../src/server/device-auth', () => ({
  resolveIngestActor: async () => ({ userId: actor.userId, deviceId: 'dev_phone', isAnonymous: false }),
}));
const synced = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../src/server/drops-hub', () => ({
  publishSync: async () => {
    synced.count++;
  },
}));

const remove = handler(deleteRoute, 'DELETE');
const audio = handler(audioRoute, 'GET');
const KEY = 'users/user_phone/meetings/m_done/audio.m4a';
const BYTES = new Uint8Array(Array.from({ length: 100 }, (_, i) => i));

async function del(id: string) {
  return remove({ request: new Request(`https://eavesy.test/api/devices/sessions/${id}`, { method: 'DELETE' }), params: { id } });
}

async function listen(id: string, range?: string) {
  const headers = range ? { range } : undefined;
  return audio({ request: new Request(`https://eavesy.test/api/devices/sessions/${id}/audio`, { headers }), params: { id } });
}

async function state(id: string) {
  return row<{ deleted_at: number | null; updated_at: number }>('SELECT deleted_at, updated_at FROM meetings WHERE id = ?', id);
}

async function deleteLogs(id: string) {
  const logged = await testEnv.DB.prepare("SELECT id FROM activity_log WHERE event_type = 'meeting.delete' AND meeting_id = ?").bind(id).all();
  return logged.results.length;
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  actor.userId = 'user_phone';
  synced.count = 0;
  await resetTables('activity_log', 'meeting_segments', 'meetings', 'users');
  await insertUser('user_phone');
  await insertUser('user_other');
  await insertMeeting({ id: 'm_done', userId: 'user_phone', status: 'complete', audioR2Key: KEY });
  await insertMeeting({ id: 'm_live', userId: 'user_phone', status: 'recording' });
  // Made on another device of the same account: still the account's to delete.
  await testEnv.DB.prepare("UPDATE meetings SET device_id = 'dev_mac', updated_at = 1 WHERE id = 'm_done'").run();
  await testEnv.AUDIO_BUCKET.put(KEY, BYTES, { httpMetadata: { contentType: 'audio/mp4' } });
});

describe('DELETE /api/devices/sessions/:id', () => {
  it('soft-deletes the owner’s finished recording and tells their other devices', async () => {
    const response = await del('m_done');
    expect(response.status).toBe(200);
    const after = await state('m_done');
    expect(after?.deleted_at).toBeTruthy();
    // A bumped updated_at is what puts the tombstone in the change feed.
    expect(after?.updated_at).toBe(after?.deleted_at);
    expect(await deleteLogs('m_done')).toBe(1);
    expect(synced.count).toBe(1);
  });

  it('answers a repeat with success and changes nothing more', async () => {
    await del('m_done');
    const first = await state('m_done');
    const again = await del('m_done');
    expect(again.status).toBe(200);
    expect(await state('m_done')).toEqual(first);
    expect(await deleteLogs('m_done')).toBe(1);
    expect(synced.count).toBe(1);
  });

  it('leaves another user’s recording alone', async () => {
    actor.userId = 'user_other';
    expect((await del('m_done')).status).toBe(404);
    expect((await state('m_done'))?.deleted_at).toBeNull();
    expect(synced.count).toBe(0);
  });

  it('refuses a recording still being made', async () => {
    const response = await del('m_live');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'not_finished' });
    expect((await state('m_live'))?.deleted_at).toBeNull();
  });

  it('answers 404 for a recording that never existed', async () => {
    expect((await del('m_missing')).status).toBe(404);
  });
});

describe('GET /api/devices/sessions/:id/audio', () => {
  it('streams the whole file with ranges offered', async () => {
    const response = await listen('m_done');
    expect(response.status).toBe(200);
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('content-type')).toBe('audio/mp4');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(BYTES);
  });

  it('answers a range with just those bytes', async () => {
    const response = await listen('m_done', 'bytes=10-19');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 10-19/100');
    expect(response.headers.get('content-length')).toBe('10');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(BYTES.slice(10, 20));
  });

  it('answers a range past the end with 416', async () => {
    const response = await listen('m_done', 'bytes=500-');
    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe('bytes */100');
  });

  it('names the format when the stored file has no usable type', async () => {
    await testEnv.AUDIO_BUCKET.put(KEY, BYTES);
    await testEnv.DB.prepare("UPDATE meetings SET audio_format = 'm4a' WHERE id = 'm_done'").run();
    expect((await listen('m_done')).headers.get('content-type')).toBe('audio/mp4');
  });

  it('is the owner’s only, and gone once deleted', async () => {
    actor.userId = 'user_other';
    expect((await listen('m_done')).status).toBe(404);
    actor.userId = 'user_phone';
    await del('m_done');
    expect((await listen('m_done')).status).toBe(404);
  });

  it('answers 404 for a recording with no audio yet', async () => {
    expect((await listen('m_live')).status).toBe(404);
  });
});

describe('a recording finished from its minutes (no one file)', () => {
  async function parts(id: string, query: string, range?: string) {
    return audio({
      request: new Request(`https://eavesy.test/api/devices/sessions/${id}/audio?${query}`, { headers: range ? { range } : undefined }),
      params: { id },
    });
  }

  beforeEach(async () => {
    await insertMeeting({ id: 'm_phone', userId: 'user_phone', status: 'complete' });
    await segment('m_phone', 1, 'mic', new Uint8Array([10, 11, 12, 13]));
    await segment('m_phone', 0, 'mic', new Uint8Array([1, 2, 3]));
    // Two tracks of one minute: the mic plays.
    await segment('m_phone', 0, 'system', new Uint8Array([9, 9, 9]));
  });

  it('lists one part per minute, in order', async () => {
    const response = await parts('m_phone', 'parts=1');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      whole: false,
      parts: [
        { index: 0, offsetMs: 0, durationMs: 60_000 },
        { index: 1, offsetMs: 60_000, durationMs: 60_000 },
      ],
    });
    // The plain route has no one file to give.
    expect((await listen('m_phone')).status).toBe(404);
  });

  it('streams one minute, with ranges', async () => {
    const whole = await parts('m_phone', 'part=0');
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('audio/mp4');
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    const ranged = await parts('m_phone', 'part=1', 'bytes=1-2');
    expect(ranged.status).toBe(206);
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(new Uint8Array([11, 12]));
  });

  it('types a minute from its key when the object has no type of its own', async () => {
    const key = 'users/user_phone/meetings/m_phone/segments/2-mixed.wav';
    await testEnv.DB.prepare(
      `INSERT INTO meeting_segments (id, meeting_id, idx, track, r2_key, bytes, offset_ms, duration_ms, transcribe_status, created_at)
       VALUES ('seg_wav', 'm_phone', 2, 'mixed', ?, 2, 120000, 60000, 'complete', ?)`,
    )
      .bind(key, Date.now())
      .run();
    await testEnv.AUDIO_BUCKET.put(key, new Uint8Array([4, 5]));
    const response = await parts('m_phone', 'part=2');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/wav');
  });

  it('answers 404 for a minute that isn’t there, or another user’s', async () => {
    expect((await parts('m_phone', 'part=7')).status).toBe(404);
    expect((await parts('m_phone', 'part=x')).status).toBe(404);
    actor.userId = 'user_other';
    expect((await parts('m_phone', 'parts=1')).status).toBe(404);
    expect((await parts('m_phone', 'part=0')).status).toBe(404);
  });

  it('says when a recording has one file too', async () => {
    expect(await (await parts('m_done', 'parts=1')).json()).toEqual({ whole: true, parts: [] });
  });
});
