import { describe, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '@/db/schema';
import { createFakeEnv } from '@/server/testing/fake-env';
import { APP_WAIT_MS, CHANGE_WAIT_MS, CHECK_WAIT_MS, checkMac, endedJobs, finishRequest, joinLink, leaveLink, readPoll, type MacAnswer, type MacRequest, takeRequests, askMacApp } from './mac-requests';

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
    await joinLink(t.db, 'u2', 'mac-c', true, NOW);
    let woke = 0;
    expect(await checkMac(t.db, from, async () => { woke += 1; }, clock())).toEqual({ status: 'not_enabled' });
    expect(woke).toBe(0);
  });

  test('a Mac that answers makes it ready, and nothing is kept', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', true, NOW);
    const wake = async (userId: string) => {
      const [request] = await takeRequests(t.db, userId, 'mac-a', true, NOW);
      expect(request).toMatchObject({ operation: 'check', source: 'Claude' });
      expect(await finishRequest(t.db, userId, 'mac-a', request.id, { status: 'done' }, NOW)).toBe(true);
    };
    expect(await checkMac(t.db, from, wake, clock())).toEqual({ status: 'ready', apps: true });
    expect(await t.db.select().from(schema.macRequests)).toEqual([]);
  });

  test('a Mac that refuses ends the wait', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', true, NOW);
    const time = clock();
    const wake = async (userId: string) => {
      const [request] = await takeRequests(t.db, userId, 'mac-a', true, NOW);
      await finishRequest(t.db, userId, 'mac-a', request.id, { status: 'failed' }, NOW);
    };
    expect(await checkMac(t.db, from, wake, time)).toEqual({ status: 'not_enabled' });
    expect(time.now()).toBe(NOW);
  });

  test('a Mac that stays quiet is offline once the wait is over', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', true, NOW - 60_000);
    const time = clock();
    expect(await checkMac(t.db, from, async () => {}, time)).toEqual({ status: 'offline', last_seen: new Date(NOW - 60_000).toISOString() });
    expect(time.now() - NOW).toBeGreaterThanOrEqual(CHECK_WAIT_MS);
    expect(await t.db.select().from(schema.macRequests)).toEqual([]);
  });

  test('turning cloud access off, or signing the Mac out, ends it at once', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', true, NOW);
    await leaveLink(t.db, 'u2', 'mac-a');
    expect(await t.db.select().from(schema.macLinks)).toHaveLength(1);
    await leaveLink(t.db, 'u1', 'mac-a');
    expect(await checkMac(t.db, from, async () => {}, clock())).toEqual({ status: 'not_enabled' });
    await joinLink(t.db, 'u1', 'mac-a', true, NOW);
    t.sqlite.run("UPDATE device_tokens SET revoked_at = 2 WHERE device_id = 'mac-a'");
    expect(await checkMac(t.db, from, async () => {}, clock())).toEqual({ status: 'not_enabled' });
  });
});

describe('taking a request', () => {
  test('one Mac gets it, once', async () => {
    const t = setup();
    await pending(t);
    const both = await Promise.all([takeRequests(t.db, 'u1', 'mac-a', true, NOW), takeRequests(t.db, 'u1', 'mac-b', true, NOW)]);
    expect(both.flat()).toHaveLength(1);
    expect(await takeRequests(t.db, 'u1', 'mac-a', true, NOW)).toEqual([]);
  });

  test('another account, or a late Mac, gets nothing', async () => {
    const t = setup();
    await pending(t);
    expect(await takeRequests(t.db, 'u2', 'mac-c', true, NOW)).toEqual([]);
    expect(await takeRequests(t.db, 'u1', 'mac-a', true, NOW + 5_000)).toEqual([]);
  });

  test('a connection revoked, expired or without Mac access gets nothing done', async () => {
    for (const change of ['revoked_at = 2', `expires_at = ${NOW - 1}`, `scopes_json = '["read","write"]'`]) {
      const t = setup();
      await pending(t);
      t.sqlite.run(`UPDATE mcp_tokens SET ${change}`);
      expect(await takeRequests(t.db, 'u1', 'mac-a', true, NOW)).toEqual([]);
    }
  });

  test('a connection revoked after a Mac took the request gets no answer', async () => {
    const t = setup();
    await pending(t);
    expect(await takeRequests(t.db, 'u1', 'mac-a', true, NOW)).toHaveLength(1);
    t.sqlite.run('UPDATE mcp_tokens SET revoked_at = 2');
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', { status: 'done' }, NOW)).toBe(false);
  });

  test('only the Mac that took it answers, once and in time', async () => {
    const t = setup();
    await pending(t);
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', { status: 'done' }, NOW)).toBe(false);
    await takeRequests(t.db, 'u1', 'mac-a', true, NOW);
    expect(await finishRequest(t.db, 'u1', 'mac-b', 'r1', { status: 'done' }, NOW)).toBe(false);
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', { status: 'done' }, NOW + 5_000)).toBe(false);
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', { status: 'done' }, NOW)).toBe(true);
    expect(await finishRequest(t.db, 'u1', 'mac-a', 'r1', { status: 'failed' }, NOW)).toBe(false);
  });
});

test('one bad part of what a Mac says doesn’t lose the rest', () => {
  const id = crypto.randomUUID();
  expect(readPoll({ apps: true, jobs: [id] })).toEqual({ apps: true, jobs: [id] });
  expect(readPoll({ apps: true, jobs: Array(65).fill(id) })).toEqual({ apps: true, jobs: [] });
  expect(readPoll({ apps: true, jobs: ['x'] })).toEqual({ apps: true, jobs: [] });
  expect(readPoll({ jobs: [id] })).toEqual({ apps: false, jobs: [id] });
  expect(readPoll(null)).toEqual({ apps: false, jobs: [] });
});

describe('using an app', () => {
  /** A Mac that takes what's waiting when it's woken, and answers with `reply`. */
  const mac = (t: Setup, reply: (request: MacRequest) => MacAnswer | null, time = clock(), device = 'mac-a') => async (userId: string) => {
    for (const request of await takeRequests(t.db, userId, device, true, time.now())) {
      const answer = reply(request);
      if (answer) await finishRequest(t.db, userId, device, request.id, answer, time.now());
    }
  };
  const opened = (request: MacRequest): MacAnswer => ({ status: 'done', result: { job: request.id.toUpperCase(), state: 'awaiting_user' } });
  const ask = { app: 'Linear', goal: 'Read my issues' };

  async function propose(t: Setup) {
    await joinLink(t.db, 'u1', 'mac-a', true, NOW);
    const { job } = await askMacApp(t.db, from, 'mac_propose', ask, mac(t, opened), clock());
    return job as string;
  }

  test('the Mac gets what was asked, and only the task is kept', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', true, NOW);
    let got: MacRequest | undefined;
    const result = await askMacApp(t.db, from, 'mac_propose', ask, mac(t, (request) => { got = request; return opened(request); }), clock());
    expect(got).toMatchObject({ operation: 'mac_propose', source: 'Claude', args: ask });
    expect(result).toEqual({ job: got!.id.toUpperCase(), state: 'awaiting_user' });
    const rows = await t.db.select().from(schema.macRequests);
    expect(rows).toMatchObject([{ id: got!.id, deviceId: 'mac-a', argsJson: null, resultJson: null }]);
  });

  test('later calls go to the Mac that has the task, and leave nothing behind', async () => {
    const t = setup();
    const job = await propose(t);
    await joinLink(t.db, 'u1', 'mac-b', true, NOW);
    const other = mac(t, () => { throw new Error('not its task'); }, clock(), 'mac-b');
    const own = mac(t, (request) => ({ status: 'done', result: { state: 'ready', said: request.args.job } }));
    const wake = async (userId: string) => { await other(userId); await own(userId); };
    expect(await askMacApp(t.db, from, 'mac_status', { job }, wake, clock())).toEqual({ state: 'ready', said: job });
    expect(await t.db.select().from(schema.macRequests)).toHaveLength(1);
  });

  test('another connection can’t touch the task', async () => {
    const t = setup();
    const job = await propose(t);
    t.sqlite.run(`INSERT INTO mcp_tokens(id,user_id,token_hash,name,scopes_json,created_at) VALUES ('t2','u1','h2','ChatGPT','["read","mac"]',1)`);
    let woke = 0;
    const call = askMacApp(t.db, { ...from, mcpTokenId: 't2' }, 'mac_status', { job }, async () => { woke += 1; }, clock());
    await expect(call).rejects.toThrow('Unknown or expired task');
    await expect(askMacApp(t.db, from, 'mac_status', {}, async () => { woke += 1; }, clock())).rejects.toThrow('Unknown or expired task');
    expect(woke).toBe(0);
  });

  test('a Mac with an older Eavesy is never asked', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', false, NOW);
    await expect(askMacApp(t.db, from, 'mac_propose', ask, async () => {}, clock())).rejects.toThrow('older Eavesy');
    await t.db.insert(schema.macRequests).values({ id: 'r1', userId: 'u1', mcpTokenId: 't1', source: 'Claude', operation: 'mac_propose', status: 'pending', createdAt: NOW, expiresAt: NOW + 5_000 });
    expect(await takeRequests(t.db, 'u1', 'mac-a', false, NOW)).toEqual([]);
    // Updating it is noticed at once.
    await joinLink(t.db, 'u1', 'mac-a', true, NOW);
    expect((await t.db.select().from(schema.macLinks))[0].apps).toBe(true);
  });

  test('a call no Mac took is taken back', async () => {
    const t = setup();
    const job = await propose(t);
    const time = clock();
    await expect(askMacApp(t.db, from, 'mac_act', { job }, async () => {}, time)).rejects.toThrow('Nothing was done');
    expect(time.now() - NOW).toBeGreaterThanOrEqual(APP_WAIT_MS);
    expect(await takeRequests(t.db, 'u1', 'mac-a', true, NOW)).toEqual([]);
  });

  test('a call the Mac took but didn’t answer may have happened', async () => {
    const t = setup();
    const job = await propose(t);
    const silent = mac(t, () => null);
    await expect(askMacApp(t.db, from, 'mac_act', { job }, silent, clock())).rejects.toThrow('Don’t repeat it');
    await expect(askMacApp(t.db, from, 'mac_look', { job }, silent, clock())).rejects.toThrow('didn’t answer in time');
  });

  test('a request for an app the Mac didn’t confirm can still be looked up', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', true, NOW);
    const error = await askMacApp(t.db, from, 'mac_propose', ask, mac(t, () => null), clock()).then(() => null, (e: Error) => e);
    const job = error!.message.match(/job (\S+)\.$/)![1];
    expect(await askMacApp(t.db, from, 'mac_status', { job }, mac(t, () => ({ status: 'done', result: { state: 'ready' } })), clock())).toEqual({ state: 'ready' });
  });

  test('what the Mac refuses comes back in its words', async () => {
    const t = setup();
    await joinLink(t.db, 'u1', 'mac-a', true, NOW);
    const refuse = mac(t, () => ({ status: 'failed', error: 'Eavesy never opens Terminal for agents.' }));
    await expect(askMacApp(t.db, from, 'mac_propose', ask, refuse, clock())).rejects.toThrow('never opens Terminal');
    expect(await t.db.select().from(schema.macRequests)).toEqual([]);
  });

  test('waiting goes on until something changes, or long enough', async () => {
    const t = setup();
    const job = await propose(t);
    let asks = 0;
    const changes = mac(t, () => ({ status: 'done', result: ++asks < 3 ? { cursor: 'a', unchanged: true } : { state: 'ready', cursor: 'b' } }));
    expect(await askMacApp(t.db, from, 'mac_wait', { job, after: 'a' }, changes, clock())).toEqual({ state: 'ready', cursor: 'b' });
    expect(asks).toBe(3);
    const time = clock();
    const never = async (userId: string) => {
      await time.sleep(5_000);
      await mac(t, () => ({ status: 'done', result: { cursor: 'a', unchanged: true } }), time)(userId);
    };
    expect(await askMacApp(t.db, from, 'mac_wait', { job, after: 'a' }, never, time)).toMatchObject({ unchanged: true });
    expect(time.now() - NOW).toBe(CHANGE_WAIT_MS);
  });

  test('a Mac learns to end a task whose connection was revoked', async () => {
    const t = setup();
    const job = (await propose(t)).toLowerCase();
    expect(await endedJobs(t.db, 'u1', 'mac-a', [job], NOW)).toEqual([]);
    // Another Mac never had it.
    expect(await endedJobs(t.db, 'u1', 'mac-b', [job], NOW)).toEqual([job]);
    t.sqlite.run('UPDATE mcp_tokens SET revoked_at = 2');
    expect(await endedJobs(t.db, 'u1', 'mac-a', [job], NOW)).toEqual([job]);
  });
});
