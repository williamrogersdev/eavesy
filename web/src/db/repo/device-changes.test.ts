import { describe, expect, mock, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '@/db/schema';
mock.module('cloudflare:workers', () => ({ env: {}, waitUntil: () => undefined }));
import { createFakeEnv } from '@/server/testing/fake-env';
import { START_CURSOR, decodeCursor, encodeCursor, mergeChanges } from '@/lib/device-changes';
import { create, get, replaceNote, setImageText, setThumb, softDelete } from './captures';
import { listCaptureChanges, listRecordingChanges } from './device-changes';

function setup() {
  const fake = createFakeEnv();
  const db = drizzle(fake.env.DB, { schema });
  const run = (sql: string, params: unknown[] = []) => fake.sqlite.run(sql, params as never[]);
  run(`INSERT INTO users (id, email, created_at, updated_at) VALUES ('u1', 'a@example.com', 1, 1), ('u2', 'b@example.com', 1, 1)`);
  run(
    `INSERT INTO devices (id, user_id, name, platform, root_folder_path, last_seen_at, created_at) VALUES ('d_mac', 'u1', 'Studio Mac', 'macos', '/x', 1, 1), ('d_phone', 'u1', 'iPhone', 'ios', '', 1, 1)`,
  );
  const meeting = (id: string, o: { status?: string; updatedAt: number; deletedAt?: number | null; user?: string; device?: string; tldr?: string }) => {
    run(
      `INSERT INTO meetings (id, user_id, title, started_at, source, status, device_id, client_session_id, audio_r2_key, audio_format, audio_bytes, duration_sec, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, 1000, 'desktop', ?, ?, ?, 'k', 'm4a', 99, 12, 1000, ?, ?)`,
      [id, o.user ?? 'u1', `Title ${id}`, o.status ?? 'complete', o.device ?? 'd_mac', `client-${id}`, o.updatedAt, o.deletedAt ?? null],
    );
    if (o.tldr) {
      run(`INSERT INTO summaries (id, meeting_id, tldr, generated_by_model, generated_at) VALUES (?, ?, ?, 'm', 1)`, [`summary_${id}`, id, o.tldr]);
    }
  };
  const capture = async (kind: 'image' | 'note' | 'video', o: { mode?: 'screenshot' | 'photo' | 'note' | 'screen'; device?: string; user?: string; transcript?: string } = {}) =>
    create(db, {
      userId: o.user ?? 'u1',
      kind,
      captureMode: o.mode ?? (kind === 'note' ? 'note' : kind === 'video' ? 'screen' : 'screenshot'),
      title: `${kind} capture`,
      r2Key: `users/u1/captures/${kind}-${Math.random().toString(36).slice(2)}.${kind === 'note' ? 'md' : 'png'}`,
      contentType: kind === 'note' ? 'text/markdown' : 'image/png',
      bytes: 5,
      deviceId: o.device ?? 'd_phone',
      clientCaptureId: crypto.randomUUID(),
      transcript: o.transcript,
    });
  const setUpdated = (id: string, at: number) => run(`UPDATE captures SET updated_at = ? WHERE id = ?`, [at, id]);
  return { db, fake, run, meeting, capture, setUpdated };
}

describe('recording changes', () => {
  test('marks meetings: started as one, linked to a calendar event, or taken by the bot', async () => {
    const t = setup();
    t.meeting('m_voice', { updatedAt: 100 });
    t.meeting('m_started', { updatedAt: 110 });
    t.meeting('m_calendar', { updatedAt: 120 });
    t.meeting('m_bot', { updatedAt: 130 });
    t.run(`UPDATE meetings SET kind = 'meeting' WHERE id = 'm_started'`);
    t.run(`UPDATE meetings SET calendar_event_id = 'evt_1' WHERE id = 'm_calendar'`);
    t.run(`UPDATE meetings SET source = 'bot' WHERE id = 'm_bot'`);
    const rows = await listRecordingChanges(t.db, { userId: 'u1', after: null, limit: 10 });
    expect(Object.fromEntries(rows.map((r) => [r.id, r.meeting]))).toEqual({
      m_voice: false,
      m_started: true,
      m_calendar: true,
      m_bot: true,
    });
    await t.capture('note');
    expect((await listCaptureChanges(t.db, { userId: 'u1', after: null, limit: 10 }))[0].meeting).toBe(false);
  });

  test('finished recordings of every device, deleted ones included, oldest change first', async () => {
    const t = setup();
    t.meeting('m_new', { updatedAt: 300, tldr: 'x'.repeat(400), device: 'd_phone' });
    t.meeting('m_old', { updatedAt: 100 });
    t.meeting('m_gone', { updatedAt: 200, deletedAt: 250 });
    t.meeting('m_busy', { updatedAt: 150, status: 'processing' });
    t.meeting('m_other_user', { updatedAt: 120, user: 'u2' });
    const rows = await listRecordingChanges(t.db, { userId: 'u1', deviceId: 'd_phone', after: null, limit: 10 });
    expect(rows.map((r) => r.id)).toEqual(['m_old', 'm_gone', 'm_new']);
    const gone = rows[1];
    expect(gone.deletedAt).toBe(250);
    expect(gone.kind).toBe('recording');
    const fresh = rows[2];
    expect(fresh).toMatchObject({
      type: 'session',
      clientId: 'client-m_new',
      title: 'Title m_new',
      contentType: 'audio/mp4',
      bytes: 99,
      durationSec: 12,
      createdAt: 1000,
      updatedAt: 300,
      deletedAt: null,
      hasThumb: false,
      deviceName: 'iPhone',
      thisDevice: true,
      source: 'desktop',
    });
    expect(fresh.preview).toHaveLength(300);
    expect(rows[0].thisDevice).toBe(false);
    expect(rows[0].preview).toBeNull();
  });

  test('resumes after a position, including a later id at the same change time', async () => {
    const t = setup();
    t.meeting('m_a', { updatedAt: 100 });
    t.meeting('m_b', { updatedAt: 100 });
    t.meeting('m_c', { updatedAt: 101 });
    const rows = await listRecordingChanges(t.db, { userId: 'u1', after: { updatedAt: 100, id: 'm_a' }, limit: 10 });
    expect(rows.map((r) => r.id)).toEqual(['m_b', 'm_c']);
  });
});

describe('capture changes', () => {
  test('images and notes from every device with their kind, deleted ones included, other kinds left out', async () => {
    const t = setup();
    const note = await t.capture('note');
    const photo = await t.capture('image', { mode: 'photo', transcript: 'recognized text' });
    const shot = await t.capture('image', { device: 'd_mac' });
    const video = await t.capture('video');
    const gone = await t.capture('image');
    const other = await t.capture('note', { user: 'u2' });
    t.setUpdated(note, 10);
    t.setUpdated(photo, 20);
    t.setUpdated(shot, 30);
    t.setUpdated(video, 35);
    t.setUpdated(gone, 40);
    t.setUpdated(other, 45);
    await softDelete(t.db, { captureId: gone, userId: 'u1' });
    const rows = await listCaptureChanges(t.db, { userId: 'u1', deviceId: 'd_mac', after: null, limit: 10 });
    expect(rows.map((r) => r.id)).toEqual([note, photo, shot, gone]);
    expect(rows.map((r) => r.kind)).toEqual(['note', 'photo', 'screenshot', 'screenshot']);
    expect(rows[0].preview).toBeNull();
    expect(rows[1].preview).toBe('recognized text');
    expect(rows[1]).toMatchObject({ thisDevice: false, deviceName: 'iPhone', contentType: 'image/png', hasThumb: false });
    expect(rows[2].thisDevice).toBe(true);
    expect(rows.map((r) => r.source)).toEqual(['web', 'web', 'web', 'web']);
    expect(rows[3].deletedAt).not.toBeNull();
  });
});

describe('what moves a capture in the feed', () => {
  test('a delete bumps updated_at past what a client already holds', async () => {
    const t = setup();
    const id = await t.capture('image');
    t.setUpdated(id, 50);
    await softDelete(t.db, { captureId: id, userId: 'u1' });
    const [row] = await listCaptureChanges(t.db, { userId: 'u1', after: { updatedAt: 50, id }, limit: 10 });
    expect(row.id).toBe(id);
    expect(row.deletedAt).toBe(row.updatedAt);
  });

  test('a delete of a capture that is not the caller\'s changes nothing', async () => {
    const t = setup();
    const id = await t.capture('image', { user: 'u2' });
    expect(await softDelete(t.db, { captureId: id, userId: 'u1' })).toBe(false);
    expect((await get(t.db, { captureId: id, userId: 'u2' }))?.deletedAt).toBeNull();
  });

  test('a thumbnail reaches a device that already read the image without one', async () => {
    const t = setup();
    const id = await t.capture('image');
    t.setUpdated(id, 70);
    expect(await setThumb(t.db, { captureId: id, userId: 'u1', thumbR2Key: 'users/u1/captures/x.thumb.jpg' })).toBe(true);
    const [row] = await listCaptureChanges(t.db, { userId: 'u1', after: { updatedAt: 70, id }, limit: 10 });
    expect(row.id).toBe(id);
    expect(row.hasThumb).toBe(true);
    expect(row.updatedAt).toBeGreaterThan(70);
  });

  test('only the first delete of a capture counts', async () => {
    const t = setup();
    const id = await t.capture('note');
    expect(await softDelete(t.db, { captureId: id, userId: 'u1' })).toBe(true);
    t.setUpdated(id, 90);
    expect(await softDelete(t.db, { captureId: id, userId: 'u1' })).toBe(false);
    const [row] = await listCaptureChanges(t.db, { userId: 'u1', after: null, limit: 10 });
    expect(row.updatedAt).toBe(90);
  });

  test('a thumbnail goes only to an image of the caller', async () => {
    const t = setup();
    const note = await t.capture('note');
    const theirs = await t.capture('image', { user: 'u2' });
    expect(await setThumb(t.db, { captureId: note, userId: 'u1', thumbR2Key: 'k' })).toBe(false);
    expect(await setThumb(t.db, { captureId: theirs, userId: 'u1', thumbR2Key: 'k' })).toBe(false);
  });

  test('recognized text is stored as the transcript and moves updated_at', async () => {
    const t = setup();
    const id = await t.capture('image');
    t.setUpdated(id, 10);
    const at = await setImageText(t.db, { captureId: id, userId: 'u1', text: 'hello' });
    expect(at).toBeGreaterThan(10);
    const row = await get(t.db, { captureId: id, userId: 'u1' });
    expect(row).toMatchObject({ transcript: 'hello', transcriptStatus: 'complete', updatedAt: at });
  });

  test('recognized text is refused for a note, someone else\'s image or a deleted one', async () => {
    const t = setup();
    const note = await t.capture('note');
    const theirs = await t.capture('image', { user: 'u2' });
    const gone = await t.capture('image');
    await softDelete(t.db, { captureId: gone, userId: 'u1' });
    for (const captureId of [note, theirs, gone]) {
      expect(await setImageText(t.db, { captureId, userId: 'u1', text: 'x' })).toBeNull();
    }
  });
});

describe('note edits that name the change time they started from', () => {
  test('an edit goes through while the note has not changed since', async () => {
    const t = setup();
    const id = await t.capture('note', { transcript: 'one' });
    const started = (await get(t.db, { captureId: id, userId: 'u1' }))!;
    const at = await replaceNote(t.db, {
      captureId: id,
      userId: 'u1',
      text: 'two',
      bytes: 3,
      r2Key: 'next',
      ifNotUpdatedAfter: started.updatedAt,
    });
    expect(at).not.toBeNull();
  });

  test('an edit is refused once the note has changed after that time', async () => {
    const t = setup();
    const id = await t.capture('note', { transcript: 'one' });
    const started = (await get(t.db, { captureId: id, userId: 'u1' }))!;
    await replaceNote(t.db, { captureId: id, userId: 'u1', text: 'elsewhere', bytes: 9, r2Key: 'mid' });
    const at = await replaceNote(t.db, {
      captureId: id,
      userId: 'u1',
      text: 'mine',
      bytes: 4,
      r2Key: 'next',
      ifNotUpdatedAfter: started.updatedAt,
    });
    expect(at).toBeNull();
    expect((await get(t.db, { captureId: id, userId: 'u1' }))?.transcript).toBe('elsewhere');
  });
});

describe('the feed end to end', () => {
  test('pages through both tables with an opaque cursor and loses nothing', async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) t.meeting(`m_${i}`, { updatedAt: 100 + i * 2 });
    for (let i = 0; i < 5; i++) t.setUpdated(await t.capture(i % 2 ? 'note' : 'image'), 101 + i * 2);
    const seen: string[] = [];
    let cursorText: string | null = null;
    for (let guard = 0; guard < 20; guard++) {
      const cursor = decodeCursor(cursorText);
      const [sessions, captures] = await Promise.all([
        listRecordingChanges(t.db, { userId: 'u1', after: cursor.session, limit: 3 }),
        listCaptureChanges(t.db, { userId: 'u1', after: cursor.capture, limit: 3 }),
      ]);
      const page = mergeChanges({ sessions, captures, cursor, limit: 3 });
      seen.push(...page.items.map((i) => i.updatedAt.toString()));
      cursorText = encodeCursor(page.cursor);
      if (!page.more) break;
    }
    expect(seen).toEqual(['100', '101', '102', '103', '104', '105', '106', '107', '108', '109']);
    expect(START_CURSOR.session).toBeNull();
  });
});
