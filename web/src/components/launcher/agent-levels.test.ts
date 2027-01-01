import { describe, expect, test } from 'bun:test';
import { levelHint } from './agent-levels';

const agent = { lasts: 'always', stopped: false } as const;

describe('levelHint', () => {
  test('full access says what it can do without asking', () => {
    expect(levelHint(agent, 'full')).toBe('It can use any app without asking: read and send your mail and messages, see your passwords, run commands, change settings and spend money.');
  });

  test('says when a choice will end', () => {
    expect(levelHint({ ...agent, lasts: 'agent' }, 'big_steps')).toEndWith('This lasts until it or Eavesy quits.');
    expect(levelHint({ ...agent, lasts: 'eavesy' }, 'big_steps')).toEndWith('This lasts until Eavesy quits.');
    // Asking first is where it goes back to anyway.
    expect(levelHint({ ...agent, lasts: 'agent' }, 'ask')).not.toContain('quits');
  });

  test('a stopped agent asks next time whatever its level', () => {
    expect(levelHint({ ...agent, stopped: true }, 'full')).toBe('You stopped it, so its next request asks first.');
    expect(levelHint({ ...agent, stopped: true }, 'ask')).not.toContain('stopped');
  });
});
