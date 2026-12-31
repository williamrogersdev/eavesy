/** scripts/test-accounts.mjs writes to the live tables itself, so it is held here to what the real sign-ins expect. */
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { testAccounts } from '../../../scripts/test-accounts.mjs';
import { Route as LinkRoute } from '../../src/routes/api/computers/link';
import { Route as PairStartRoute } from '../../src/routes/api/devices/pair/start';
import { Route as PairStatusRoute } from '../../src/routes/api/devices/pair/status';
import { resolveIngestActor } from '../../src/server/device-auth';
import { handler, insertUser, testEnv } from './support';

const SITE = 'https://eavesy.com';
/** The Cloudflare API, as far as the script uses it. */
const cloudflare = {
  async request({ method, body }: { method: string; path: string; body?: unknown }) {
    if (method === 'GET') return { result: [{ name: 'eavesy', uuid: 'db' }] };
    const { sql, params } = body as { sql: string; params: unknown[] };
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
    expect((await run('list')).agents).toHaveLength(2);
  });
});
