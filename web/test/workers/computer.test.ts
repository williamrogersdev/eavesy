import { describe, expect, it, vi } from 'vitest';
import { ComputerController } from '../../computer/machine';
import { validDraft, type ComputerView } from '../../src/lib/cloud-computer';

function setup() {
  const data = new Map<string, unknown>();
  const store = {
    get: async (k: string | string[]) => Array.isArray(k)
      ? new Map(k.map(key => [key, data.get(key)])) : structuredClone(data.get(k)),
    put: async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) data.set(key, structuredClone(value));
    },
    setAlarm: vi.fn(async (_when: number) => {}),
    delete: async (k: string) => data.delete(k),
    deleteAlarm: vi.fn(async () => {}),
    deleteAll: async () => data.clear(),
  };
  const file = new Uint8Array(130000).fill(51);
  const fetch = vi.fn(async (_url: string, _options: { body: string }) => new Response(file));
  const host = {
    running: false,
    setInactivityTimeout: vi.fn(async (_timeout: number) => {}),
    start: vi.fn((_options: unknown) => { host.running = true; }),
    destroy: vi.fn(async () => { host.running = false; }),
    getTcpPort: () => ({ fetch }),
  };
  const make = () => new ComputerController(store as unknown as DurableObjectStorage, host as unknown as Container);
  return { data, store, host, file, fetch, make, machine: make() };
}

const draft = { op: 'propose', connection: 'agent', app: 'calc', content: 'Company\tSource\nOne\tExample' } as const;
describe('Cloud computer', () => {
  it('limits plain-text and spreadsheet proposals', () => {
    expect(validDraft('writer', 'é'.repeat(30001))).toBe(false);
    expect(validDraft('writer', 'a\u202Eb')).toBe(false);
    expect(validDraft('calc', 'a\tb\n=1+2\t3')).toBe(true);
    expect(validDraft('calc', '\t'.repeat(24))).toBe(false);
    expect(validDraft('calc', '\n'.repeat(200))).toBe(false);
    expect(validDraft('unknown', '')).toBe(false);
  });

  it('runs offline after approval without client polling, then saves and restores the last document', async () => {
    const { machine, host, fetch, make, data, file } = setup();
    const request = await (await machine.handle(draft)).json<ComputerView>();
    expect(request).toEqual({ id: expect.any(String), state: 'review' });
    const { id } = request;
    expect((await machine.handle({ ...draft, connection: null })).status).toBe(400);
    expect((await machine.handle({ op: 'withdraw', connection: 'other', id })).status).toBe(409);
    expect((await machine.handle({ op: 'frame', id })).status).toBe(409);
    expect((await machine.handle({ op: 'start', id: 'stale' })).status).toBe(409);
    expect(host.start).not.toHaveBeenCalled();
    expect((await (await machine.handle({ op: 'start', id })).json<ComputerView>()).state).toBe('starting');
    expect(host.start).not.toHaveBeenCalled();
    const recovered = make();
    await recovered.alarm();
    expect(host.start).toHaveBeenCalledWith({ enableInternet: false });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ op: 'prepare', app: draft.app, content: draft.content, id });
    expect(data.has('file-1')).toBe(true);
    expect(await (await recovered.handle({ op: 'withdraw', connection: 'agent', id })).json())
      .toEqual({ id, state: 'ready', saved: true });
    expect((await recovered.handle({ op: 'status', connection: 'other', id })).status).toBe(409);
    const view = await (await recovered.handle({ op: 'current' })).json<ComputerView>();
    expect(view).not.toHaveProperty('connection');
    expect(view.agent).toBe(true);
    file.fill(52);
    await recovered.alarm();
    expect(JSON.parse(fetch.mock.calls[1][1].body).op).toBe('save');
    const download = await recovered.handle({ op: 'download', id });
    expect(download.headers.get('content-disposition')).toContain('ods');
    expect(new Uint8Array(await download.arrayBuffer()).every(v => v === 52)).toBe(true);
    await recovered.handle({ op: 'sleep', id });
    expect(host.running).toBe(false);
    expect((await recovered.handle({ op: 'key', key: 'Return', id })).status).toBe(409);
    const reopen = make();
    await reopen.handle({ op: 'start', id });
    await reopen.alarm();
    expect(atob(JSON.parse(fetch.mock.calls.at(-1)![1].body).restore)).toBe('4'.repeat(file.length));
    expect((await (await reopen.handle({ op: 'current' })).json<ComputerView>()).expires).toBe(view.expires);
    await reopen.handle({ op: 'purge' });
    expect(host.running).toBe(false);
    expect(data.size).toBe(0);
  });

  it('keeps an offline desktop alive across checkpoints and reattachment without extending its deadline', async () => {
    const { machine, host, store, make, data } = setup();
    const { id } = await (await machine.handle(draft)).json<ComputerView>();
    const { until } = await (await machine.handle({ op: 'start', id })).json<ComputerView>();
    expect(host.setInactivityTimeout).not.toHaveBeenCalled();
    await machine.alarm();
    expect(host.setInactivityTimeout).toHaveBeenCalledWith(180000);
    expect(store.setAlarm.mock.calls.at(-1)![0]).toBeLessThanOrEqual(Date.now() + 60000);
    const afterRestart = make();
    await afterRestart.keepUntilCheckpoint();
    await afterRestart.alarm();
    expect(host.setInactivityTimeout).toHaveBeenCalledTimes(2);
    expect(host.start).toHaveBeenCalledOnce();
    expect((data.get('job') as ComputerView).until).toBe(until);
    (data.get('job') as ComputerView).until = Date.now() - 1;
    await afterRestart.alarm();
    expect(host.running).toBe(false);
    expect((data.get('job') as ComputerView).state).toBe('sleeping');
    expect(host.destroy).toHaveBeenCalledOnce();
  });

  it('ends failed launches and does not revive a cancelled or expired computer', async () => {
    const { machine, host, fetch, data } = setup();
    const { id } = await (await machine.handle(draft)).json<ComputerView>();
    await machine.handle({ op: 'start', id });
    fetch.mockRejectedValueOnce(new Error('not ready'));
    await machine.alarm();
    const job = data.get('job') as ComputerView & { startBy: number };
    job.startBy = Date.now() - 1;
    await machine.alarm();
    expect(host.running).toBe(false);
    expect((await (await machine.handle({ op: 'current' })).json<ComputerView>()).state).toBe('failed');
    await machine.handle({ op: 'start', id });
    await machine.handle({ op: 'sleep', id });
    await machine.alarm();
    expect(host.start).toHaveBeenCalledOnce();
    (data.get('job') as ComputerView).expires = Date.now() - 1;
    await machine.alarm();
    expect(data.size).toBe(0);
  });

  it('keeps a good checkpoint when the application stops responding', async () => {
    const { machine, fetch, host } = setup();
    const { id } = await (await machine.handle(draft)).json<ComputerView>();
    await machine.handle({ op: 'start', id });
    await machine.alarm();
    const before = await (await machine.handle({ op: 'download', id })).arrayBuffer();
    fetch.mockRejectedValueOnce(new Error('dialog'));
    expect((await machine.handle({ op: 'sleep', id })).ok).toBe(false);
    expect(host.running).toBe(true);
    host.running = false;
    expect((await (await machine.handle({ op: 'current' })).json<ComputerView>()).state).toBe('sleeping');
    const after = await (await machine.handle({ op: 'download', id })).arrayBuffer();
    expect(after).toEqual(before);
  });
});
