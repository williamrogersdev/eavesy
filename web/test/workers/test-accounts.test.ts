/** scripts/test-accounts.mjs writes to the live tables itself, so it is held here to what the real sign-ins expect. */
import { applyD1Migrations } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema';
import { COMPUTER_ACCESS } from '../../src/lib/computers';
import { answerLink, startLink } from '../../src/server/computers';
import { testAccounts } from '../../../scripts/test-accounts.mjs';
import { Route as LinkRoute } from '../../src/routes/api/computers/link';
import { Route as PairStartRoute } from '../../src/routes/api/devices/pair/start';
import { Route as PairStatusRoute } from '../../src/routes/api/devices/pair/status';
import { resolveIngestActor } from '../../src/server/device-auth';
import { handler, insertUser, testEnv } from './support';

const SITE = 'https://eavesy.com';
/** The Cloudflare API, as far as the script uses it. */
let failOn: RegExp | null = null;
const cloudflare = {
  async request({ method, body }: { method: string; path: string; body?: unknown }) {
    if (method === 'GET') return { result: [{ name: 'eavesy', uuid: 'db' }] };
    const { sql, params } = body as { sql: string; params: unknown[] };
    if (failOn && failOn.test(sql)) throw new Error('D1 went away');
    return { result: [{ results: (await testEnv.DB.prepare(sql).bind(...params).all()).results }] };
  },
};
const run = (...argv: string[]) => testAccounts(cloudflare, 'account', argv);
const post = (route: Parameters<typeof handler>[0], path: string, body: BodyInit) =>
  handler(route, 'POST')({ request: new Request(`${SITE}${path}`, { method: 'POST', body }), params: {} });

const startMac = async (deviceId: string) =>
  (await post(PairStartRoute, '/api/devices/pair/start', JSON.stringify({ deviceId, name: 'Virtual Mac', rootFolderPath: '~/Eavesy' }))).json<{ code: string; verificationUrl: string }>();
const macStatus = async (code: string, deviceId: string) =>
  (await post(PairStatusRoute, '/api/devices/pair/status', JSON.stringify({ code, deviceId }))).json<{ status: string; token: string }>();
const actorOf = (token: string) => resolveIngestActor(new Request(SITE, { headers: { authorization: `Bearer ${token}` } }));

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  await run('setup');
  await run('setup');
});

afterEach(() => {
  failOn = null;
});

describe('test accounts', () => {
  it('signs a waiting Mac in to a test account, and out again', async () => {
    const deviceId = crypto.randomUUID();
    const { verificationUrl, code } = await startMac(deviceId);
    expect(await run('approve-mac', verificationUrl)).toEqual({ approved: 'Virtual Mac', account: 'user_test_solo' });
    await expect(run('approve-mac', code)).rejects.toThrow('ran out or was used');
    const { status, token } = await macStatus(code, deviceId);
    expect(status).toBe('paired');
    expect(await actorOf(token)).toMatchObject({ userId: 'user_test_solo', deviceId });

    // The same Mac again, as someone else: the first sign-in ends.
    const again = await startMac(deviceId);
    await run('approve-mac', again.code, 'mate');
    const second = await macStatus(again.code, deviceId);
    expect(await actorOf(second.token)).toMatchObject({ userId: 'user_test_mate' });
    await expect(actorOf(token)).rejects.toThrow('invalid_device_token');

    expect(await run('sign-out', 'mate')).toMatchObject({ macs: 1 });
    await expect(actorOf(second.token)).rejects.toThrow('invalid_device_token');
  });

  it('leaves a real person’s Mac and account alone', async () => {
    const deviceId = crypto.randomUUID();
    await insertUser('user_real');
    await testEnv.DB.prepare(`INSERT INTO devices (id, user_id, name, platform, root_folder_path, last_seen_at, created_at) VALUES (?, 'user_real', 'Mac', 'macos', '~', 1, 1)`).bind(deviceId).run();
    const { code } = await startMac(deviceId);
    await expect(run('approve-mac', code)).rejects.toThrow('belongs to a real account');
    expect(await testEnv.DB.prepare('SELECT user_id FROM devices WHERE id = ?').bind(deviceId).first('user_id')).toBe('user_real');
    expect((await macStatus(code, deviceId)).status).toBe('failed');
    await expect(run('approve-mac', code, 'user_real')).rejects.toThrow('Unknown test account');
  });

  it('allows a computer, whose script then collects its keys', async () => {
    const form = { computer_id: crypto.randomUUID(), name: 'vm.local', platform: 'macos', apps: 'claude-code cli' };
    const started = await (await post(LinkRoute, '/api/computers/link', new URLSearchParams(form).toString())).text();
    const line = (text: string, name: string) => new RegExp(`^${name} (.+)$`, 'm').exec(text)?.[1] ?? '';
    expect(await run('approve-computer', line(started, 'url'), 'lead')).toEqual({ approved: 'vm.local', account: 'user_test_lead', access: 'notes' });
    const done = await (await post(LinkRoute, '/api/computers/link', new URLSearchParams({ secret: line(started, 'secret') }).toString())).text();
    expect(line(done, 'status')).toBe('done');
    expect(line(done, 'key-cli')).toMatch(/^nt_/);
    expect((await run('list')).agents).toEqual([
      expect.objectContaining({ account: 'user_test_lead', name: 'Claude Code on vm.local' }),
      expect.objectContaining({ account: 'user_test_lead', name: 'Eavesy command line on vm.local' }),
    ]);
  });

  it('allows a computer by its name, only while no other waits under it', async () => {
    const db = drizzle(testEnv.DB, { schema });
    const start = () => startLink(db, { computerId: crypto.randomUUID(), name: 'Test Mac 42', platform: 'macos', apps: ['cli'] });
    await start();
    expect(await run('approve-computer', 'name=Test Mac 42', 'mate')).toEqual({ approved: 'Test Mac 42', account: 'user_test_mate', access: 'notes' });
    await expect(run('approve-computer', 'name=Test Mac 42', 'mate')).rejects.toThrow('ran out or was answered');
    await start();
    await start();
    await expect(run('approve-computer', 'name=Test Mac 42', 'mate')).rejects.toThrow('More than one');
  });

  it('lets the same code be tried again when an approval breaks off', async () => {
    const deviceId = crypto.randomUUID();
    const { code } = await startMac(deviceId);
    failOn = /^INSERT INTO device_tokens/;
    await expect(run('approve-mac', code)).rejects.toThrow(/^D1 went away$/);
    failOn = null;
    await run('approve-mac', code);
    expect((await macStatus(code, deviceId)).status).toBe('paired');
  });

  it('says so when the code could not be freed', async () => {
    const { code } = await startMac(crypto.randomUUID());
    failOn = /^INSERT INTO device_tokens|claimed_by_user_id = NULL/;
    await expect(run('approve-mac', code)).rejects.toThrow('could not be freed');
  });

  it('takes back what was approved but not collected when it signs out', async () => {
    const deviceId = crypto.randomUUID();
    const { code } = await startMac(deviceId);
    await run('approve-mac', code);
    await run('sign-out', 'solo');
    expect((await macStatus(code, deviceId)).status).toBe('expired');
  });

  it.each(COMPUTER_ACCESS)('gives a computer the same "%s" access as the Allow page', async (access) => {
    const db = drizzle(testEnv.DB, { schema });
    const grants = [];
    for (const allow of [(code: string) => answerLink(db, 'user_test_mate', code, access), (code: string) => run('approve-computer', code, 'mate', access)]) {
      const { code, codeHash } = await startLink(db, { computerId: crypto.randomUUID(), name: 'vm', platform: 'macos', apps: ['cli'] });
      await allow(code);
      grants.push(await testEnv.DB.prepare('SELECT status, scopes_json, agent_mode, user_id FROM computer_links WHERE code_hash = ?').bind(codeHash).first());
    }
    expect(grants[1]).toEqual(grants[0]);
  });
});
