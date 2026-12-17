import { expect, test } from 'bun:test';
import { assistantComputer } from './assistant-computer';
import { DEFAULT_STYLE, systemPrompt, toolsFor } from './assistant';
import { ComputerController } from '../../computer/machine';

const flags = ['workspaces', 'cloud_computer'];
test('only capable workspaces receive cloud tools', () => {
  for (const features of [['workspaces'], ['cloud_computer'], ['phone', ...flags]]) {
    expect(toolsFor(features).map(t => t.name)).not.toContain('cloud_research_propose');
    expect(systemPrompt(DEFAULT_STYLE, [], features)).not.toContain('cloud_research_propose');
  }
  expect(toolsFor(flags).filter(t => t.name.startsWith('cloud_')).map(t => t.name)).toEqual([
    'cloud_research_propose', 'cloud_computer_propose', 'cloud_computer_status', 'cloud_computer_withdraw',
  ]);
  expect(systemPrompt(DEFAULT_STYLE, [], flags)).toContain('state TX');
});

function setup() {
  const store = new Map();
  const machine = new ComputerController({
    get: async (key: string) => store.get(key),
    put: async (value: object) => { for (const [k,v] of Object.entries(value)) store.set(k, structuredClone(v)); },
    setAlarm: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => store.clear(),
  } as unknown as DurableObjectStorage, { running: false } as Container);
  const call = (name: string, args: unknown, auth = 'Bearer fixtureA', allowed = true) =>
    assistantComputer(new Request('https://test.invalid/api/assistant/computer', {
      method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify({ name, args }),
    }), {
      actor: async () => ({ userId: 'owner', deviceId: 'test' }),
      admit: async () => allowed,
      send: async (owner, command) => {
        expect(owner).toBe('owner');
        expect(JSON.stringify(command)).not.toContain('fixture');
        return machine.handle(command);
      },
    });
  return { call, store };
}

test('Dallas proposal reaches the real controller and stays in review for its owner', async () => {
  const { call, store } = setup();
  const response = await call('cloud_research_propose', { city: 'Dallas', state: 'TX', category: 'pallet' });
  expect(response.status).toBe(200);
  const { job, state } = await response.json();
  expect(state).toBe('review');
  expect(store.get('job').research.source).toEqual({ city: 'DALLAS', state: 'TX', category: 'pallet' });
  expect(store.get('job').agent).toBe(true);
  expect((await call('cloud_computer_withdraw', { job }, 'Bearer fixtureB')).ok).toBe(false);
  expect(await (await call('cloud_computer_status', { job })).json()).toEqual({ job, state, completed: 0, total: 1, failed: 0, rows: 0, saved: false });
  expect((await (await call('cloud_computer_withdraw', { job })).json()).state).toBe('withdrawn');
  expect(store.size).toBe(0);
});

test('no approval controls, credential substitution, mixed input, over-budget requests or private page targets', async () => {
  const { call, store } = setup();
  const draft = { app: 'writer', content: 'Example', steps: ['Section'] };
  expect((await call('cloud_computer_propose', draft, '')).status).toBe(401);
  expect((await call('cloud_computer_propose', draft, 'Bearer fixtureA', false)).status).toBe(429);
  expect((await call('cloud_computer_propose', { ...draft, connection: 'someone' })).status).toBe(400);
  expect((await call('cloud_research_propose', { urls: ['https://localhost/'] })).status).toBe(400);
  expect((await call('cloud_research_propose', { city: 'Dallas', state: 'TX', urls: ['https://example.org'] })).status).toBe(400);
  for (const op of ['run', 'research', 'download', 'start', 'discard', 'current', 'save', 'pause']) {
    expect((await call(op, {})).status).toBe(400);
  }
  expect(store.size).toBe(0);
  const { job } = await (await call('cloud_computer_propose', draft)).json();
  store.get('job').state = 'starting';
  const status = await (await call('cloud_computer_withdraw', { job })).json();
  expect(status.state).toBe('starting');
  expect(status.content).toBeUndefined();
  expect(store.get('job').content).toBe('Example');
});

test('native menu isolates pairings and never offers model tools for owner actions', async () => {
  const { call, store } = setup();
  expect(toolsFor(flags).map(t => t.name)).not.toContain('desktop_tray');
  expect((await call('desktop_tray', {})).status).toBe(204);
  const { job } = await (await call('cloud_computer_propose', { app:'writer', content:'private', steps:['one','two'] })).json();
  expect(await (await call('desktop_tray', {})).json()).toEqual({
    job, kind:'writer', state:'review', phase:'pending', saved:false, completed:0, total:2,
  });
  expect((await call('desktop_tray', {}, 'Bearer fixtureB')).status).toBe(204);
  const control = (action: string, id = job, auth = 'Bearer fixtureA') => call('desktop_tray', { id, action }, auth);
  for (const action of ['start','discard','run','research','type','download','save']) {
    expect((await control(action)).status).toBe(400);
  }
  expect((await control('resumeEdits')).status).toBe(409);
  expect(store.get('job').state).toBe('review');
  expect((await control('stopEdits', job, 'Bearer fixtureB')).status).toBe(409);
  expect((await control('pauseEdits', crypto.randomUUID())).status).toBe(409);
  expect((await call('desktop_tray', { id:job, action:'resumeEdits', connection:'other' })).status).toBe(400);
});
