import { expect, test } from 'bun:test';
import { nameOf } from './card-name';

const session = (id: number, name: string, agent: string | null, cwd: string | null = null) => ({ id, name, origin: { agent, cwd } });

test('says whose session it is when both agents are in one folder', () => {
  const claude = session(1, 'demo', 'claude', '~/demo');
  const codex = session(2, 'demo on main', 'codex', '~/demo');
  expect(nameOf(claude, [claude, codex])).toBe('demo (Claude)');
  expect(nameOf(codex, [claude, codex])).toBe('demo on main (Codex)');
});

test('says it for the same name in two folders', () => {
  const items = [session(1, 'demo', 'claude', '~/a/demo'), session(2, 'demo', 'codex', '~/b/demo')];
  expect(items.map((item) => nameOf(item, items))).toEqual(['demo (Claude)', 'demo (Codex)']);
});

test('leaves other names alone', () => {
  const items = [session(1, 'demo', 'claude', '~/demo'), session(2, 'demo on main', 'claude', '~/demo'), session(3, 'docs', 'codex', '~/docs'), session(4, 'demo', null)];
  expect(items.map((item) => nameOf(item, items))).toEqual(['demo', 'demo on main', 'docs', 'demo']);
});
