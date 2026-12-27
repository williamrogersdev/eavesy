import { expect, test } from 'bun:test';
import { laterMoves, nameOf, repeatsCard, titleOf } from './card-name';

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

test('titles a card with a sentence that names who asks', () => {
  const title = (summary: string | null, kind = 'approval', remote = false) => titleOf({ kind, summary }, 'Claude', remote);
  expect(title('wants to run a command')).toBe('Claude wants to run a command');
  expect(title('finished: Rewrote the guide.', 'finished')).toBe('Claude finished: Rewrote the guide.');
  // Already a sentence, or a name that starts small.
  expect(title('Claude needs your permission to use Bash')).toBe('Claude needs your permission to use Bash');
  expect(title('iOS build is ready', 'finished')).toBe('iOS build is ready');
  // A connected app's own words aren't Claude Code's.
  expect(title('your export is ready', 'finished', true)).toBe('your export is ready');
  expect(title(null)).toBe('Claude needs your approval');
  expect(title(null, 'question')).toBe('Claude has a question');
  expect(title(null, 'finished')).toBe('Claude finished');
});

test('says how many questions there are', () => {
  const ask = (count: number) => titleOf({ kind: 'question', summary: 'Which one?', request: { questions: Array(count).fill({}) } }, 'Codex', false);
  expect(ask(1)).toBe('Codex has a question');
  expect(ask(2)).toBe('Codex has 2 questions');
});

test('writes out a spoken line only when it says more than the card', () => {
  const item = { name: 'eavesy', summary: 'wants to run a command', suggestion: null as string | null };
  expect(repeatsCard('eavesy: wants to run a command.', item, false)).toBe(true);
  expect(repeatsCard('3 sessions need you. First, eavesy: wants to run a command.', item, false)).toBe(true);
  expect(repeatsCard('eavesy: wants to run a command outside its sandbox.', item, false)).toBe(false);
  expect(repeatsCard('You said: no. eavesy: wants to run a command.', item, false)).toBe(false);
  const asks = { name: 'eavesy', summary: 'asks: Ship it?', suggestion: 'Yes.' };
  expect(repeatsCard("eavesy: asks: Ship it? I'd say: Yes. Send that?", asks, true)).toBe(true);
  // No reply box, so the suggestion is only in the line.
  expect(repeatsCard("eavesy: asks: Ship it? I'd say: Yes. Send that?", asks, false)).toBe(false);
  // The box started from something else.
  expect(repeatsCard("eavesy: asks: Ship it? I'd say: No. Send that?", asks, true)).toBe(false);
  // The choices are on the card.
  const question = { name: 'eavesy', summary: 'Ship it?', suggestion: null, request: { questions: [{ options: [{ label: 'Yes' }, { label: 'No' }] }] } };
  expect(repeatsCard('eavesy: Ship it? Yes, or No.', question, false)).toBe(true);
  expect(repeatsCard('eavesy: Ship it? Yes, or No. Friday is a holiday.', question, false)).toBe(false);
  const three = { ...question, request: { questions: [{ options: [{ label: 'Yes' }, { label: 'No' }, { label: 'Later' }] }] } };
  expect(repeatsCard('eavesy: Ship it? Yes, or No, or Later.', three, false)).toBe(true);
  const two = { ...question, request: { questions: [...question.request.questions, ...three.request.questions] } };
  expect(repeatsCard('eavesy: Ship it? 2 questions, on the card.', two, false)).toBe(true);
  expect(repeatsCard('eavesy: Ship it? 2 questions, on the card. Friday is a holiday.', two, false)).toBe(false);
  // What Eavesy would answer is more than the choices.
  expect(repeatsCard("eavesy: Ship it? Yes, or No. I'd say: Yes. Send that?", { ...question, suggestion: 'Yes.' }, false)).toBe(false);
});

test('offers Later only when it would show another session', () => {
  const approval = { kind: 'approval' }, question = { kind: 'question' }, finished = { kind: 'finished' };
  expect(laterMoves([])).toBe(false);
  expect(laterMoves([question])).toBe(false);
  expect(laterMoves([approval, question])).toBe(false);
  expect(laterMoves([approval, question, approval])).toBe(true);
  expect(laterMoves([finished, finished])).toBe(false);
});
