import { expect, test } from 'bun:test';
import { run } from '../src/main';

async function cli(argv: string[], answers: Record<string, unknown>, key = 'nt_good') {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let out = '';
  let err = '';
  const code = await run(argv, {
    out: (text) => (out += text),
    err: (text) => (err += text),
    env: { EAVESY_API_KEY: key },
    cwd: '/home/me/api',
    hostname: 'linux-laptop.local',
    requestId: () => 'request-1',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/v1', '');
      calls.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return path in answers ? Response.json(answers[path]) : Response.json({ error: { message: 'too many messages' } }, { status: 429 });
    }) as typeof fetch,
  });
  return { code, out, err, calls };
}
const me = { you: 'Codex · linux-laptop', account: 'a@b.test', messages: [{ id: 4, from: 'Claude · Mac mini', at: '2026-12-30T10:00:00Z', text: 'Lock first.' }], agents: [], connected_not_checked_in: [{ connection: 'Cursor' }] };

test('check-in says who and where it is, and prints what waits', async () => {
  const { code, out, calls } = await cli(['agents', 'check-in', '--as', 'Codex', '--doing', 'Tests'], { '/agents/check-in': me });
  expect(code).toBe(0);
  expect(calls).toEqual([{ path: '/agents/check-in', body: { agent: 'Codex', computer: 'linux-laptop', workspace: 'api', doing: 'Tests' } }]);
  expect(out).toContain('on a@b.test');
  expect(out).toContain('[4] Claude · Mac mini');
  expect(out).toContain('not checked in: Cursor');
});

test('shows whose agent a teammate’s is', async () => {
  const shared = { ...me, shared_project: '2 people are in this project.', messages: [{ ...me.messages[0], teammate: 'Sam' }], agents: [{ agent: 'Codex', teammate: 'Sam', doing: null, project: 'Launch', workspace: null, active: true, last_seen: '2026-12-30T10:00:00Z' }] };
  const { out } = await cli(['agents', 'check-in'], { '/agents/check-in': shared });
  expect(out).toContain('[4] Claude · Mac mini (Sam)');
  expect(out).toContain('Codex (Sam)  at work');
  expect(out).toContain('2 people are in this project.');
});

test('send goes out under the full name, shows what was waiting, and says when nobody is reached', async () => {
  const { code, out, err, calls } = await cli(['agents', 'send', 'Done', 'here', '--to', 'Mac mini', '--reply-to', '4'], {
    '/agents/check-in': me,
    '/agents/messages': { id: 5, reaches: [], note: 'NOT DELIVERED YET: no agent fits.' },
  });
  expect(code).toBe(0);
  expect(calls[1]).toEqual({ path: '/agents/messages', body: { agent: me.you, text: 'Done here', request_id: 'request-1', to: 'Mac mini', reply_to: 4 } });
  expect(err).toContain('NOT DELIVERED YET');
  expect(out).toContain('Lock first.');
});

test('a failed send still shows the messages checking in took', async () => {
  const { code, err } = await cli(['agents', 'send', 'Hi'], { '/agents/check-in': me });
  expect(code).toBe(1);
  expect(err).toContain('Lock first.');
});

test('needs a key, and a real command', async () => {
  const none = await cli(['agents', 'check-in'], {}, '');
  expect([none.code, none.calls.length]).toEqual([2, 0]);
  expect(none.err).toContain('needs an API key');
  expect((await cli(['agents', 'shout'], {})).code).toBe(2);
});
