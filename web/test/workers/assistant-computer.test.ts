import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, expect, it, vi } from 'vitest';
import { Route } from '../../src/routes/api/assistant/computer';
import { handler, insertDeviceActor, resetTables, testEnv } from './support';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../src/server/cloud-computer', () => ({ computer: send }));
vi.mock('../../src/server/auth', () => ({ resolveActor: async () => { throw new Error('no session'); } }));
beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  await resetTables('device_tokens', 'devices', 'rate_limits', 'users');
});

it('only a live paired device can create a reviewed desktop plan and the seventh request is rate limited', async () => {
  const token = await insertDeviceActor('cloud-owner','cloud-device');
  const post = (value: string) => handler(Route,'POST')({
    request: new Request('https://eavesy.com/api/assistant/computer', {
      method: 'POST', headers: { authorization: 'Bearer ' + value, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'cloud_research_propose', args: { city:'Dallas', state:'TX', category:'pallet' } }),
    }), params: {},
  });
  expect((await post('unpaired')).status).toBe(401);
  send.mockImplementation(() => Response.json({ id: crypto.randomUUID(), state:'review' }));
  for (let i = 0; i < 6; i++) expect((await post(token)).status).toBe(200);
  expect((await post(token)).status).toBe(429);
  expect(send).toHaveBeenCalledTimes(6);
  expect(send.mock.calls[0][1]).toBe('cloud-owner');
  expect(send.mock.calls[0][2]).toEqual({ op:'plan', connection:expect.stringMatching(/^assistant-[a-f0-9]{64}$/), source:{ city:'DALLAS', state:'TX', category:'pallet' } });
  await testEnv.DB.prepare('UPDATE device_tokens SET revoked_at = ? WHERE device_id = ?').bind(Date.now(),'cloud-device').run();
  expect((await post(token)).status).toBe(401);
});
