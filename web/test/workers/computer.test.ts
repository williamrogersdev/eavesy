import { describe, expect, it, vi } from 'vitest';
import { ComputerController } from '../../computer/machine';
import { validDraft, type ComputerView } from '../../src/lib/cloud-computer';

function setup(browser?: import('@cloudflare/workers-types').BrowserRun) {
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
  const make = () => new ComputerController(store as unknown as DurableObjectStorage, host as unknown as Container, browser);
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

  it('recovers a replaced container once without extending time or replaying an input', async () => {
    const { machine, fetch, host, make } = setup();
    const { id } = await (await machine.handle(draft)).json<ComputerView>();
    const { until } = await (await machine.handle({ op: 'start', id })).json<ComputerView>();
    await machine.alarm();
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await machine.handle({ op: 'type', text: 'one', id })).status).toBe(409);
    const next = make();
    expect(await (await next.handle({ op: 'current' })).json()).toMatchObject({ state: 'sleeping', recoverUntil: until });
    expect(host.start).toHaveBeenCalledOnce();
    expect((await next.handle({ op: 'recover', id: 'wrong' })).status).toBe(409);
    expect(await (await next.handle({ op: 'recover', id })).json()).toMatchObject({ state: 'starting', until });
    await next.alarm();
    expect(fetch.mock.calls.map(call => JSON.parse(call[1].body).op)).toEqual(['prepare', 'type', 'prepare']);
    expect(JSON.parse(fetch.mock.calls[2][1].body).restore).toBeTruthy();
    host.running = false;
    expect((await next.handle({ op: 'recover', id })).status).toBe(409);
    expect(host.start).toHaveBeenCalledTimes(2);
  });

  it('limits recovery to unexpected loss with time to restore', async () => {
    const { machine, fetch, data } = setup();
    const { id } = await (await machine.handle(draft)).json<ComputerView>();
    await machine.handle({ op: 'start', id });
    await machine.alarm();
    await machine.handle({ op: 'sleep', id });
    expect((await machine.handle({ op: 'recover', id })).status).toBe(409);
    await machine.handle({ op: 'start', id });
    await machine.alarm();
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await machine.alarm();
    expect((data.get('job') as ComputerView).recoverUntil).toBeTruthy();
    (data.get('job') as ComputerView).recoverUntil = Date.now() + 1000;
    expect((await machine.handle({ op: 'recover', id })).status).toBe(409);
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

describe('Approved cloud research', () => {
  const source = { urls: ['https://example.org/one', 'https://example.org/two'] };
  const plan = { op: 'plan', source, connection: 'agent' } as const;
  const success = () => Response.json({ success: true, result: 'One\nrow\tonly' });

  it('reads only reviewed pages, pauses between sources and builds the sheet without a client', async () => {
    const quickAction = vi.fn().mockResolvedValueOnce(success()).mockRejectedValueOnce(new Error('unavailable'));
    const { machine, host, make, fetch } = setup({ quickAction } as never);
    expect((await machine.handle({ ...plan, source: { urls: ['http://example.org/'] } })).ok).toBe(false);
    const { id } = await (await machine.handle(plan)).json<ComputerView>();
    await machine.alarm();
    expect((await machine.handle({ op: 'start', id })).status).toBe(409);
    expect(quickAction).not.toHaveBeenCalled();
    await machine.handle({ op: 'research', id });
    await machine.alarm();
    await machine.handle({ op: 'pause', id });
    const paused = make();
    await paused.alarm();
    expect(quickAction).toHaveBeenCalledOnce();
    expect(quickAction).toHaveBeenCalledWith('markdown', expect.objectContaining({ url: source.urls[0], setJavaScriptEnabled: false }));
    expect(host.running).toBe(false);
    const status = { op: 'status', id, connection: 'agent' } as const;
    expect(await (await paused.handle(status)).json()).toEqual({
      id, state: 'paused', completed: 1, total: 2, failed: 0, rows: 1, saved: false,
    });
    expect((await paused.handle({ ...status, connection: 'other' })).status).toBe(409);
    await paused.handle({ op: 'resume', id });
    await paused.alarm();
    await make().alarm();
    expect(quickAction).toHaveBeenCalledTimes(2);
    expect(host.start).toHaveBeenCalledWith({ enableInternet: false });
    const sheet = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sheet.app).toBe('calc');
    expect(sheet.content.split('\n')).toHaveLength(3);
    expect(sheet.content).toContain('One row only');
    expect(sheet.content).toContain(source.urls[1] + '\tFailed');
    expect(await (await paused.handle(status)).json()).toEqual({
      id, state: 'ready', completed: 2, total: 2, failed: 1, rows: 1, saved: true,
    });
    await paused.handle({ op: 'sleep', id });
    await paused.handle({ op: 'start', id });
    await paused.alarm();
    expect(quickAction).toHaveBeenCalledTimes(2);
  });

  it('marks interrupted reads once and never continues after discard', async () => {
    const quickAction = vi.fn();
    const { machine, make, data, host } = setup({ quickAction } as never);
    const { id } = await (await machine.handle(plan)).json<ComputerView>();
    await machine.handle({ op: 'research', id });
    (data.get('job') as { reading: boolean }).reading = true;
    await make().alarm();
    const view = await (await machine.handle({ op: 'current' })).json<ComputerView>();
    expect(view.research).toMatchObject({ completed: 1, failed: 1 });
    await machine.handle({ op: 'discard', id });
    await make().alarm();
    expect(quickAction).not.toHaveBeenCalled();
    expect(host.start).not.toHaveBeenCalled();
  });

  it('fits fifty long public links and multibyte excerpts in one valid desktop draft', async () => {
    const urls = Array.from({ length: 50 }, (_, i) => 'https://example.org/' + 'a'.repeat(275) + i);
    const quickAction = vi.fn(async () => Response.json({ success: true, result: '🥭'.repeat(1024) }));
    const { machine } = setup({ quickAction } as never);
    const { id } = await (await machine.handle({ ...plan, source: { urls } })).json<ComputerView>();
    await machine.handle({ op: 'research', id });
    for (const _url of urls) await machine.alarm();
    const view = await (await machine.handle({ op: 'current' })).json<ComputerView>();
    expect(view.state).toBe('starting');
    expect(view.research?.rows).toBe(50);
    expect(validDraft('calc', view.content)).toBe(true);
    expect(view.content).not.toContain('\uFFFD');
  });

  it('looks up freight only after approval, retaining the filing and purchasing caveat', async () => {
    const registry = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json([{
      legal_name: 'ACME\tProduce', power_units: 3, classdef: 'PRIVATE PROPERTY',
      dot_number: '123', crgo_produce: 'X', mcs150_date: '20251231',
    }]));
    try {
      const { machine, host } = setup();
      const { id } = await (await machine.handle({ ...plan, source: { city: 'Dallas', state: 'tx', category: 'pallet' } })).json<ComputerView>();
      expect(registry).not.toHaveBeenCalled();
      await machine.handle({ op: 'research', id });
      await machine.alarm();
      expect(host.running).toBe(false);
      const job = await (await machine.handle({ op: 'current' })).json<ComputerView>();
      expect(job.research).toMatchObject({ completed: 1, failed: 0, rows: 1 });
      expect(job.content).toContain('ACME Produce\tDALLAS\tTX');
      expect(job.content).toContain('dot_number=123');
      expect(job.content).toContain('Purchasing activity unverified.');
      await machine.alarm();
      expect(host.running).toBe(true);
    } finally { registry.mockRestore(); }
  });
});

describe('Reviewed cloud edits', () => {
  const deck = { ...draft, app: 'impress', content: 'Weekly update\nResearch', steps: ['Sources\nTwo sites', 'Next steps\nReview'] } as const;
  const propose = () => ({ ...deck, steps: [...deck.steps] });

  it('requires explicit review, checkpoints each edit and limits agent status to progress', async () => {
    const { machine, fetch, make, data } = setup();
    const { id } = await (await machine.handle(propose())).json<ComputerView>();
    expect((await machine.handle({ op: 'start', id })).status).toBe(409);
    await machine.alarm();
    expect(fetch).not.toHaveBeenCalled();
    await machine.handle({ op: 'run', id });
    await machine.alarm();
    expect((await machine.handle({ op: 'run', id })).status).toBe(409);
    expect((await machine.handle({ op: 'type', text: 'test', id })).status).toBe(409);
    await machine.alarm();
    const status = async () => (await machine.handle({ op: 'status', connection: 'agent', id })).json();
    expect(await status()).toEqual({ id, state: 'ready', saved: true, phase: 'running', completed: 1, total: 2 });
    await machine.handle({ op: 'pause', id });
    const restarted = make();
    await restarted.alarm();
    expect(await status()).toMatchObject({ phase: 'paused', completed: 1 });
    expect((await restarted.handle({ op: 'key', key: 'Return', id })).status).toBe(409);
    await restarted.handle({ op: 'resume', id });
    await restarted.alarm();
    expect(await status()).toMatchObject({ phase: 'complete', completed: 2 });
    expect(fetch.mock.calls.map(call => JSON.parse(call[1].body).op)).toEqual(['prepare', 'append', 'save', 'append']);
    const download = await restarted.handle({ op: 'download', id });
    expect(download.headers.get('content-type')).toContain('opendocument.presentation');
    expect(download.headers.get('content-disposition')).toContain('.odp');
    expect((data.get('job') as ComputerView).saved).toBeTruthy();
    expect((await restarted.handle({ op: 'type', text: 'manual', id })).status).toBe(200);
  });

  it('stops permanently on takeover and does not rerun after reopening', async () => {
    const { machine, fetch } = setup();
    const { id } = await (await machine.handle({ ...draft, steps: ['Example\tTwo'] })).json<ComputerView>();
    await machine.handle({ op: 'run', id });
    await machine.alarm();
    await machine.handle({ op: 'takeover', id });
    expect((await machine.handle({ op: 'resume', id })).status).toBe(409);
    await machine.handle({ op: 'sleep', id });
    await machine.handle({ op: 'start', id });
    await machine.alarm();
    await machine.alarm();
    expect(fetch.mock.calls.some(call => JSON.parse(call[1].body).op === 'append')).toBe(false);
  });

  it('keeps the prior file when the result of an edit is uncertain', async () => {
    const { machine, fetch, make } = setup();
    const { id } = await (await machine.handle(propose())).json<ComputerView>();
    await machine.handle({ op: 'run', id });
    await machine.alarm();
    const before = await (await machine.handle({ op: 'download', id })).arrayBuffer();
    fetch.mockRejectedValueOnce(new Error('lost reply'));
    await machine.alarm();
    const next = make();
    await next.alarm();
    expect(await (await next.handle({ op: 'current' })).json()).toMatchObject({
      state: 'sleeping', workflow: { phase: 'interrupted', completed: 0 },
    });
    expect(await (await next.handle({ op: 'download', id })).arrayBuffer()).toEqual(before);
    await next.handle({ op: 'recover', id });
    await next.alarm();
    await next.alarm();
    expect(fetch.mock.calls.filter(call => JSON.parse(call[1].body).op === 'append')).toHaveLength(1);
  });

  it('requires a new owner decision for each interrupted edit and restores only the confirmed prefix', async () => {
    const { machine, fetch, make } = setup();
    const { id } = await (await machine.handle(propose())).json<ComputerView>();
    await machine.handle({ op: 'run', id });
    await machine.alarm();
    fetch.mockResolvedValueOnce(new Response('first confirmed document'));
    await machine.alarm();
    fetch.mockRejectedValueOnce(new Error('uncertain second edit'));
    await machine.alarm();
    const next = make();
    const current = async () => (await next.handle({ op: 'current' })).json<ComputerView>();
    const first = (await current()).workflow!.recoveryId!;
    expect(first).toBeTruthy();
    expect((await next.handle({ op: 'continue', id, recoveryId: first })).status).toBe(409);
    await next.handle({ op: 'recover', id });
    await next.alarm();
    expect(atob(JSON.parse(fetch.mock.calls.at(-1)![1].body).restore)).toBe('first confirmed document');
    expect(await (await next.handle({ op: 'status', connection: 'agent', id })).json()).toEqual({
      id, state: 'ready', phase: 'interrupted', completed: 1, total: 2, saved: true,
    });
    expect((await next.handle({ op: 'resume', id })).status).toBe(409);
    expect((await next.handle({ op: 'key', id, key: 'Return' })).status).toBe(409);
    expect((await next.handle({ op: 'continue', id, recoveryId: first })).ok).toBe(true);
    expect((await next.handle({ op: 'continue', id, recoveryId: first })).status).toBe(409);
    fetch.mockRejectedValueOnce(new Error('another interruption'));
    await next.alarm();
    await next.handle({ op: 'start', id });
    await next.alarm();
    const second = (await current()).workflow!.recoveryId!;
    expect(second).not.toBe(first);
    expect((await next.handle({ op: 'continue', id, recoveryId: first })).status).toBe(409);
    expect((await next.handle({ op: 'continue', id, recoveryId: second })).ok).toBe(true);
    await next.alarm();
    expect((await current()).workflow).toEqual({ phase: 'complete', completed: 2, steps: deck.steps });
    expect(fetch.mock.calls.map(c => JSON.parse(c[1].body)).filter(b => b.op === 'append').map(b => b.text))
      .toEqual([deck.steps[0], deck.steps[1], deck.steps[1], deck.steps[1]]);
  });

  it('prevents retry after the owner takes over a restored file', async () => {
    const { machine, fetch } = setup();
    const { id } = await (await machine.handle(propose())).json<ComputerView>();
    await machine.handle({ op: 'run', id });
    await machine.alarm();
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await machine.alarm();
    await machine.handle({ op: 'recover', id });
    await machine.alarm();
    const restored = await (await machine.handle({ op: 'current' })).json<ComputerView>();
    expect(restored.workflow?.phase).toBe('interrupted');
    const recoveryId = restored.workflow!.recoveryId!;
    expect(recoveryId).toBeTruthy();
    await machine.handle({ op: 'takeover', id });
    expect((await machine.handle({ op: 'continue', id, recoveryId })).status).toBe(409);
    expect((await machine.handle({ op: 'type', text: 'manual', id })).ok).toBe(true);
  });

  it('rejects malformed or oversized edits and never silently turns them into plain drafts', async () => {
    const { machine } = setup();
    for (const steps of [[], [''], Array(25).fill('test'), ['A'.repeat(45)], ['1\n2\n3\n4\n5\n6']]) {
      expect((await machine.handle({ ...propose(), steps })).status).toBe(400);
    }
    for (const steps of [['a\nb'], ['é'.repeat(30000)], [Array(25).fill('A').join('\t')]]) {
      expect((await machine.handle({ ...draft, steps })).status).toBe(400);
    }
    expect(validDraft('impress', 'Title\nOne\nTwo')).toBe(true);
    expect(validDraft('impress', 'Title\n\t')).toBe(false);
  });
});

describe('Native cloud menu controls', () => {
  const connection = 'assistant-fixture';
  const tray = { op: 'tray', connection } as const;
  it('pauses and resumes approved edits, stops at a checkpoint and never grants owner controls', async () => {
    const { machine, host, data } = setup();
    const { id } = await (await machine.handle({ ...draft, connection, steps:['two','three'] })).json<ComputerView>();
    const action = (name: import('../../src/lib/cloud-computer').TrayControl) =>
      machine.handle({ ...tray, control: { id, action:name } });
    expect((await action('resumeEdits')).status).toBe(409);
    expect((await machine.handle({ ...tray, connection:'assistant-another' })).status).toBe(204);
    expect(host.start).not.toHaveBeenCalled();
    await machine.handle({ op:'run', id });
    await machine.alarm();
    await machine.alarm();
    expect((await machine.handle({ ...tray, control:{ id:crypto.randomUUID(), action:'stopEdits' } })).status).toBe(409);
    expect(await (await action('pauseEdits')).json()).toEqual({ id, kind:'calc', saved:true, state:'ready', phase:'paused', completed:1, total:2 });
    await machine.alarm();
    expect((await action('resumeEdits')).ok).toBe(true);
    expect((await action('resumeEdits')).status).toBe(409);
    expect((await action('stopEdits')).ok).toBe(true);
    await machine.alarm();
    expect((data.get('job') as ComputerView).workflow).toMatchObject({ phase:'stopped', completed:1 });
    expect((await action('resumeEdits')).status).toBe(409);
  });

  it('can finish approved research early while preserving source counts and the collected rows', async () => {
    const quickAction = vi.fn(async () => Response.json({ success:true, result:'Reviewed source' }));
    const { machine, make, fetch } = setup({ quickAction } as never);
    const source = { urls:['https://example.org/one','https://example.org/two'] };
    const { id } = await (await machine.handle({ op:'plan', source, connection })).json<ComputerView>();
    const action = (name: import('../../src/lib/cloud-computer').TrayControl) =>
      machine.handle({ ...tray, control: { id, action:name } });
    expect((await action('finishResearch')).status).toBe(409);
    await machine.handle({ op:'research', id });
    expect((await action('finishResearch')).status).toBe(409);
    await machine.alarm();
    expect((await action('pauseResearch')).ok).toBe(true);
    await make().alarm();
    expect((await action('resumeResearch')).ok).toBe(true);
    expect((await action('finishResearch')).ok).toBe(true);
    await make().alarm();
    expect(quickAction).toHaveBeenCalledOnce();
    expect(await (await machine.handle(tray)).json()).toEqual({ id, kind:'pages', state:'ready', saved:true, completed:1, total:2, failed:0, rows:1 });
    expect(JSON.parse(fetch.mock.calls[0][1].body).content).toContain('Reviewed source');
    expect((await action('finishResearch')).status).toBe(409);
  });
});
