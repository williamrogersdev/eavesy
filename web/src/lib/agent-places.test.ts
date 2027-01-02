import { describe, expect, test } from 'bun:test';
import type { RoomAgent } from '@/server/agent-room';
import type { Computer } from '@/server/computers';
import { agentApp, agentName, agentPlaces, placeMissing } from './agent-places';

const agent = (name: string, more: Partial<RoomAgent> = {}): RoomAgent => ({
  agent: name, label: name, connection: 'Claude', computer: null, computer_id: null, doing: null, project: null, workspace: null,
  active: false, last_seen: '2027-01-01T00:00:00.000Z', tasks: [], unread: 0, ...more,
});
const computer = (id: string | null, name: string, more: Partial<Computer> = {}): Computer => ({ id, name, connected: true, last_used: null, agents: [], eavesy_app: false, ...more });

describe('agentPlaces', () => {
  test('puts an agent on its computer by connection, by name, and by part of a name', () => {
    const places = agentPlaces(
      [
        agent('Codex', { computer_id: 'c1' }),
        agent('Claude Code · Mac mini', { computer: 'Mac mini' }),
        agent('Claude Code · linux LAPTOP', { computer: 'linux LAPTOP' }),
      ],
      [computer('c1', 'Will’s Mac Mini'), computer('c2', 'Linux laptop')],
    );
    expect(places.map((place) => [place.name, place.agents.length])).toEqual([['Will’s Mac Mini', 2], ['Linux laptop', 1]]);
  });

  test('does not guess between two computers that both fit', () => {
    const places = agentPlaces([agent('Codex · MacBook', { computer: 'MacBook' })], [computer('c1', 'MacBook Pro'), computer('c2', 'MacBook Air')]);
    expect(places.find((place) => place.agents.length)?.name).toBe('MacBook');
    expect(places).toHaveLength(3);
  });

  test('work comes first and computers that are not connected last', () => {
    const places = agentPlaces(
      [agent('A · old', { computer: 'old' }), agent('B · cloud', { computer: 'cloud', active: true }), agent('C', { teammate: 'Sam' }), agent('D')],
      [computer('gone', 'Gone', { connected: false }), computer('idle', 'Idle')],
    );
    expect(places.map((place) => place.kind)).toEqual(['cloud', 'computer', 'teammate', 'unknown', 'computer', 'computer']);
    expect(places.slice(-2).map((place) => place.name)).toEqual(['Idle', 'Gone']);
    expect(places.map(placeMissing)).toEqual([false, false, false, false, false, true]);
  });

  test('a computer that was just cut off says so, unless a hosted app still reaches from it', () => {
    const off = [computer('c1', 'Mac mini', { connected: false })];
    const own = agent('Codex · Mac mini', { computer: 'Mac mini', computer_id: 'c1', active: true });
    expect(agentPlaces([own], off).map(placeMissing)).toEqual([true]);
    expect(agentPlaces([own, agent('Claude · Mac mini', { computer: 'Mac mini' })], off).map(placeMissing)).toEqual([false]);
  });

  test('a teammate’s agent is not put on a computer of the user’s', () => {
    const places = agentPlaces([agent('Codex · Mac mini', { computer: 'Mac mini', teammate: 'Sam' })], [computer('c1', 'Mac mini')]);
    expect(places.find((place) => place.name === 'Mac mini')?.agents).toEqual([]);
  });
});

test('agentName leaves out the computer and sets the app apart', () => {
  expect(agentName({ agent: 'Claude Code · billing · Mac mini', computer: 'Mac mini' })).toEqual({ name: 'billing', app: 'Claude Code' });
  expect(agentName({ agent: 'Codex · Linux laptop', computer: 'Linux laptop' })).toEqual({ name: 'Codex', app: null });
  expect(agentName({ agent: 'cloud', computer: 'cloud' })).toEqual({ name: 'cloud', app: null });
});

test('agentApp goes by the name, then the connection', () => {
  expect(agentApp('Reviewer', 'Codex on Mac mini')).toBe('codex');
  expect(agentApp('Claude Code · codex fixes', 'Claude')).toBe('claude');
  expect(agentApp('Reviewer', null)).toBe('other');
});
