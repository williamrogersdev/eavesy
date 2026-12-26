import { describe, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '@/db/schema';
import { createFakeEnv } from '@/server/testing/fake-env';
import { CHECK_WAIT_MS, checkMac, finishRequest, joinLink, leaveLink, takeRequests } from './mac-requests';

const NOW = 1_000_000;

function setup() {
  const t = createFakeEnv();
  t.sqlite.run("INSERT INTO users(id,created_at,updated_at) VALUES ('u1',1,1),('u2',1,1)");
  for (const [id, user] of [['mac-a', 'u1'], ['mac-b', 'u1'], ['mac-c', 'u2']]) {
    t.sqlite.run(`INSERT INTO devices(id,user_id,name,platform,root_folder_path,last_seen_at,created_at) VALUES ('${id}','${user}','Mac','macos','/',1,1)`);
    t.sqlite.run(`INSERT INTO device_tokens(id,user_id,device_id,name,token_hash,created_at) VALUES ('t-${id}','${user}','${id}','Mac','h-${id}',1)`);
  }
  t.sqlite.run(`INSERT INTO mcp_tokens(id,user_id,token_hash,name,scopes_json,created_at) VALUES ('t1','u1','h1','Claude','["read","mac"]',1)`);
  return { ...t, db: drizzle(t.env.DB, { schema }) };
}
type Setup = ReturnType<typeof setup>;

const from = { userId: 'u1', mcpTokenId: 't1', source: 'Claude' };

/** A clock that only moves when the check sleeps. */
function clock() {
  let at = NOW;
  return { now: () => at, sleep: async (ms: number) => { at += ms; } };
}

const pending = (t: Setup, id = 'r1') =>
  t.db.insert(schema.macRequests).values({ id, userId: 'u1', mcpTokenId: 't1', source: 'Claude', operation: 'check', status: 'pending', createdAt: NOW, expiresAt: NOW + 5_000 });

describe('checking the Mac', () => {
  test('without cloud access on any Mac, nothing is sent', async () => {
    const t = setup();
    await joinLink(t.db, 'u2', 'mac-c', NOW);
    let woke = 0;
    expect(await checkMac(t.db, from, async () => { woke += 1; }, clock())).toEqual({ status: 'not_enabled' });
    expect(woke).toBe(0);
  });

  test('a Mac that answers makes it ready, and nothing is kept', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', NOW);
    const wake = async (userId: string) => {
      const [request] = await takeRequests(t.db, userId, 'mac-a', NOW);
      expect(request).toMatchObject({ operation: 'check', source: 'Claude' });
      expect(await finishRequest(t.db, userId, 'mac-a', request.id, 'done', NOW)).toBe(true);
    };
    expect(await checkMac(t.db, from, wake, clock())).toEqual({ status: 'ready' });
    expect(await t.db.select().from(schema.macRequests)).toEqual([]);
  });

  test('a Mac that refuses ends the wait', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', NOW);
    const time = clock();
    const wake = async (userId: string) => {
      const [request] = await takeRequests(t.db, userId, 'mac-a', NOW);
      await finishRequest(t.db, userId, 'mac-a', request.id, 'failed', NOW);
    };
    expect(await checkMac(t.db, from, wake, time)).toEqual({ status: 'not_enabled' });
    expect(time.now()).toBe(NOW);
  });

  test('a Mac that stays quiet is offline once the wait is over', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', NOW - 60_000);
    const time = clock();
    expect(await checkMac(t.db, from, async () => {}, time)).toEqual({ status: 'offline', last_seen: new Date(NOW - 60_000).toISOString() });
    expect(time.now() - NOW).toBeGreaterThanOrEqual(CHECK_WAIT_MS);
    expect(await t.db.select().from(schema.macRequests)).toEqual([]);
  });

  test('turning cloud access off, or signing the Mac out, ends it at once', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', NOW);
    await leaveLink(t.db, 'u2', 'mac-a');
    expect(await t.db.select().from(schema.macLinks)).toHaveLength(1);
    await leaveLink(t.db, 'u1', 'mac-a');
    expect(await checkMac(t.db, from, async () => {}, clock())).toEqual({ status: 'not_enabled' });
    await joinLink(t.db, 'u1', 'mac-a', NOW);
    t.sqlite.run("UPDATE device_tokens SET revoked_at = 2 WHERE device_id = 'mac-a'");
    expect(await checkMac(t.db, from, async () => {}, clock())).toEqual({ status: 'not_enabled' });
  });
});

describe('taking a request', () => {
  test('one Mac gets it, once', async () => {
    const t = setup();
    await pending(t);
    const both = await Promise.all([takeRequests(t.db, 'u1', 'mac-a', NOW), takeRequests(t.db, 'u1', 'mac-b', NOW)]);
    expect(both.flat()).toHaveLength(1);
    expect(await takeRequests(t.db, 'u1', 'mac-a', NOW)).toEqual([]);
  });

  test('another account, or a late Mac, gets nothing', async () => {
    const t = setup();
    await pending(t);
    expect(await takeRequests(t.db, 'u2', 'mac-c', NOW)).toEqual([]);
    expect(await takeRequests(t.db, 'u1', 'mac-a', NOW + 5_000)).toEqual([]);
  });

  test('a connection revoked, expired or without Mac access gets nothing done', async () => {
    for (const change of ['revoked_at = 2', `expires_at = ${NOW - 1}`, `scopes_json = '["read","write"]'`]) {
      const t = setup();
      await pending(t);
      t.sqlite.run(`UPDATE mcp_tokens SET ${change}`);
      expect(await takeRequests(t.db, 'u1', 'mac-a', NOW)).toEqual([]);
    }
  });

  test('a connection revoked after a Mac took the request gets no answer', async () => {
    const t = setup();
    await pending(t);
    expect(await takeRequests(t.db, 'u1', 'mac-a', NOW)).toHaveLength(1);
    t.sqlite.run('UPDATE mcp_tokens SET revoked_at = 2');
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', 'done', NOW)).toBe(false);
  });

  test('only the Mac that took it answers, once and in time', async () => {
    const t = setup();
    await pending(t);
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', 'done', NOW)).toBe(false);
    await takeRequests(t.db, 'u1', 'mac-a', NOW);
    expect(await finishRequest(t.db, 'u1', 'mac-b', 'r1', 'done', NOW)).toBe(false);
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', 'done', NOW + 5_000)).toBe(false);
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', 'done', NOW)).toBe(true);
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', 'failed', NOW)).toBe(false);
  });
});
