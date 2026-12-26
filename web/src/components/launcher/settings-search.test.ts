import { describe, expect, test } from 'bun:test';
import { settingsMatch } from './settings-search';

const connections = { id: 'connections' as const, label: 'Connections', hint: 'The AI apps that can use Eavesy.' };
const shortcuts = { id: 'shortcuts' as const, label: 'Shortcuts', hint: 'Make Eavesy work the way you do.' };

describe('settingsMatch', () => {
  test('finds a page by a word it holds but doesn’t show in its name', () => {
    expect(settingsMatch('mcp', connections)).toBe(true);
    expect(settingsMatch('hotkey', shortcuts)).toBe(true);
    expect(settingsMatch('mcp', shortcuts)).toBe(false);
  });

  test('agent sessions have their own page, not Connections', () => {
    const agents = { id: 'agents' as const, label: 'Agent sessions', hint: 'Hear when Claude Code or Codex needs you, and answer from a card.' };
    expect(settingsMatch('notifications', agents)).toBe(true);
    expect(settingsMatch('session finishes', agents)).toBe(true);
    expect(settingsMatch('send_to_human', agents)).toBe(true);
    expect(settingsMatch('notifications', connections)).toBe(false);
    expect(settingsMatch('session finishes', connections)).toBe(false);
  });

  test('finds the calendar under Meetings and API keys under Assistant', () => {
    const meetings = { id: 'meetings' as const, label: 'Meetings', hint: 'Your calendar, and how each call is recorded.' };
    const assistant = { id: 'assistant' as const, label: 'Assistant', hint: 'What Eavesy may do without asking, which AI it uses, and how it talks.' };
    expect(settingsMatch('google calendar', meetings)).toBe(true);
    expect(settingsMatch('google calendar', connections)).toBe(false);
    expect(settingsMatch('api key', assistant)).toBe(true);
    expect(settingsMatch('api key', connections)).toBe(false);
  });

  test('matches the start of a word, not the middle', () => {
    expect(settingsMatch('hot', shortcuts)).toBe(true);
    expect(settingsMatch('otkey', shortcuts)).toBe(false);
  });

  test('ignores case and needs every word', () => {
    expect(settingsMatch('Claude CODE', connections)).toBe(true);
    expect(settingsMatch('claude hotkey', connections)).toBe(false);
  });
});
