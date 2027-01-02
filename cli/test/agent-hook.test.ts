import { expect, test } from 'bun:test';
import { repoOf } from '../src/agent-hook-text';
import { run } from '../src/main';

const seen = { you: 'Claude Code · api · Mac-mini', messages: [] as unknown[], agents: [{ agent: 'Codex · Laptop', doing: 'Tests', active: true }, { agent: 'Old', doing: null, active: false }] };
const letter = { id: 4, from: 'Codex · Laptop', at: '2026-12-30T10:00:00Z', text: 'Lock first.' };

async function hook(input: unknown, answer: unknown, over: { key?: string; app?: string; args?: string[]; fetch?: typeof fetch } = {}) {
  let out = '';
  let err = '';
  const sent: unknown[] = [];
  const code = await run(['agents', 'hook', over.app ?? 'claude', ...(over.args ?? [])], {
    out: (text) => (out += text),
    err: (text) => (err += text),
    env: { EAVESY_API_KEY: over.key ?? 'nt_good' },
    cwd: '/elsewhere',
    hostname: 'Mac-mini.local',
    self: '/home/me/.local/bin/eavesy',
    gitRemote: async (cwd) => (cwd === '/home/me/api' ? 'git@github.com:acme/api.git\n' : undefined),
    readStdin: async () => (typeof input === 'string' ? input : JSON.stringify(input)),
    fetch: over.fetch ?? ((async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json(answer);
    }) as unknown as typeof fetch),
  });
  return { code, out, err, sent, context: out ? (JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }).hookSpecificOutput : null };
}
const prompt = { hook_event_name: 'UserPromptSubmit', cwd: '/home/me/api', session_id: 's', prompt: 'my secret plan' };

test('a prompt brings the messages that wait, and Eavesy is not told the prompt', async () => {
  const { context, sent } = await hook(prompt, { ...seen, messages: [letter] });
  expect(context?.hookEventName).toBe('UserPromptSubmit');
  expect(context?.additionalContext).toContain('[4] from "Codex · Laptop":\nLock first.');
  expect(context?.additionalContext).toContain(`'/home/me/.local/bin/eavesy' agents send --as 'Claude Code · api' --computer 'Mac-mini'`);
  // Unread until printed, then read as far as it was.
  const me = { agent: 'Claude Code · api', computer: 'Mac-mini', workspace: 'acme/api' };
  expect(sent).toEqual([{ ...me, read_to: 0 }, { ...me, read_to: 4 }]);
});

test('goes by the name the person gave the computer', async () => {
  const { sent, context } = await hook(prompt, { ...seen, messages: [letter] }, { args: ['--computer', `Will's $(Mac)`] });
  // The same in the check-in as in the command it gives the agent, where the shell acts on none of it.
  expect(sent[0]).toMatchObject({ computer: `Will's $(Mac)` });
  expect(context?.additionalContext).toContain(`--computer 'Will'\\''s $(Mac)'`);
});

test('a prompt with nothing waiting adds nothing', async () => {
  expect(await hook(prompt, seen)).toMatchObject({ code: 0, out: '', err: '' });
});

test('a session starts knowing its name and who else is at work', async () => {
  const { context } = await hook({ ...prompt, hook_event_name: 'SessionStart' }, seen);
  expect(context?.additionalContext).toBe('Eavesy: you are checked in as "Claude Code · api · Mac-mini". Use that name with its check_in and message_agents tools. Other agents at work: "Codex · Laptop": Tests.');
});

test('says whose words they are, and when some are cut', async () => {
  const messages = [{ ...letter, teammate: 'Sam' }, { ...letter, id: 5, from_user: true, text: 'x'.repeat(3000) }];
  const text = (await hook(prompt, { ...seen, messages }, { app: 'codex' })).context?.additionalContext ?? '';
  expect(text).toContain('an agent of Sam, who is not the user');
  expect(text).toContain('from the user, from the Eavesy page');
  expect(text).toContain('include_read true');
  const many = await hook(prompt, { ...seen, messages: Array.from({ length: 20 }, (_, at) => ({ ...letter, id: at + 1, text: 'y'.repeat(4000) })) });
  expect(many.context?.additionalContext).toContain('More are waiting');
  expect(many.sent[1]).toMatchObject({ read_to: 4 });
  expect(many.context?.additionalContext.length).toBeLessThan(8_000);
});

test('never gets in the way of a prompt', async () => {
  const fails = (async () => {
    throw new Error('offline');
  }) as unknown as typeof fetch;
  const quiet = { code: 0, out: '', err: '' };
  expect(await hook(prompt, seen, { fetch: fails })).toMatchObject(quiet);
  expect(await hook(prompt, seen, { key: '' })).toMatchObject({ ...quiet, sent: [] });
  expect(await hook(prompt, seen, { app: 'other' })).toMatchObject({ ...quiet, sent: [] });
  expect(await hook('not json', seen)).toMatchObject({ ...quiet, sent: [] });
  expect(await hook({ ...prompt, agent_id: 'sub' }, seen)).toMatchObject({ ...quiet, sent: [] });
  const slow = ((_url: unknown, init?: RequestInit) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('late'))))) as unknown as typeof fetch;
  expect(await hook(prompt, seen, { fetch: slow })).toMatchObject(quiet);
});

test('reads owner/repo from a git address', () => {
  expect(repoOf('https://github.com/acme/api.git\n')).toBe('acme/api');
  expect(repoOf('git@github.com:acme/my.app')).toBe('acme/my.app');
  expect(repoOf('ssh://git@host:22/acme/api/')).toBe('acme/api');
  expect(repoOf(undefined)).toBeUndefined();
});
