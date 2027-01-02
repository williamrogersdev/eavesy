import type { RoomAgent } from '@/server/agent-room';
import type { Computer } from '@/server/computers';

const plain = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
/** "Mac mini" and "Will’s Mac Mini" are one computer to a person. Shorter words would be found inside others. */
const MIN_PART = 5;

export const agentKey = (agent: Pick<RoomAgent, 'agent' | 'teammate' | 'connection'>) => `${agent.teammate ?? ''}/${agent.connection}/${agent.agent}`;

/**
 * An agent's full name is its app, what tells its session apart, and its computer: "Claude Code · billing ·
 * Mac mini". Under that computer's heading the session is what to read, with the app beside it.
 */
export function agentName({ agent, computer }: Pick<RoomAgent, 'agent' | 'computer'>): { name: string; app: string | null } {
  const parts = agent.split(' · ').map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1 && computer && plain(parts.at(-1) ?? '') === plain(computer)) parts.pop();
  const [app, ...session] = parts;
  return session.length ? { name: session.join(' · '), app } : { name: app ?? agent, app: null };
}

export type AgentApp = 'claude' | 'codex' | 'gemini' | 'cursor' | 'other';
/** Which app it is, as far as its name or its connection's says. */
export function agentApp(...names: (string | null | undefined)[]): AgentApp {
  for (const name of names) {
    const found = /claude|codex|chatgpt|gemini|cursor/i.exec(name ?? '')?.[0].toLowerCase();
    if (found) return found === 'chatgpt' ? 'codex' : (found as AgentApp);
  }
  return 'other';
}

export interface AgentPlace {
  key: string;
  name: string;
  kind: 'computer' | 'cloud' | 'teammate' | 'unknown';
  /** Set when it is one the user connected, or that runs the Eavesy app. */
  computer: Computer | null;
  agents: RoomAgent[];
}

function computerOf(agent: RoomAgent, computers: Computer[]): Computer | null {
  const own = agent.computer_id ? computers.find((one) => one.id === agent.computer_id) : null;
  if (own) return own;
  const name = plain(agent.computer ?? '');
  if (!name) return null;
  const same = computers.find((one) => plain(one.name) === name);
  if (same) return same;
  const alike = computers.filter((one) => {
    const other = plain(one.name);
    return Math.min(name.length, other.length) >= MIN_PART && (other.includes(name) || name.includes(other));
  });
  return alike.length === 1 ? alike[0] : null;
}

/** Every computer with the agents on it: where there is work first, then the latest heard from, then the silent ones. */
export function agentPlaces(agents: RoomAgent[], computers: Computer[]): AgentPlace[] {
  const places = new Map<string, AgentPlace>();
  const at = (place: Omit<AgentPlace, 'agents'>) => {
    const known = places.get(place.key);
    if (known) return known;
    const made = { ...place, agents: [] };
    places.set(place.key, made);
    return made;
  };
  const ofComputer = (computer: Computer) => at({ key: `computer:${computer.id ?? plain(computer.name)}`, name: computer.name, kind: 'computer', computer });
  for (const agent of agents) {
    const computer = agent.teammate ? null : computerOf(agent, computers);
    const place = agent.teammate
      ? at({ key: `teammate:${agent.teammate}`, name: agent.teammate, kind: 'teammate', computer: null })
      : computer
        ? ofComputer(computer)
        : !agent.computer
          ? at({ key: 'unknown', name: 'Computer not given', kind: 'unknown', computer: null })
          : plain(agent.computer) === 'cloud'
            ? at({ key: 'cloud', name: 'Cloud', kind: 'cloud', computer: null })
            : at({ key: `named:${plain(agent.computer)}`, name: agent.computer, kind: 'computer', computer: null });
    place.agents.push(agent);
  }
  for (const computer of computers) ofComputer(computer);
  const rank = (place: AgentPlace) => (place.agents.some((agent) => agent.active) ? 0 : place.agents.length ? 1 : place.computer?.connected ? 2 : 3);
  const seen = (place: AgentPlace) => place.agents.reduce((latest, agent) => (agent.last_seen > latest ? agent.last_seen : latest), place.computer?.last_used ?? '');
  return [...places.values()].sort((a, b) => rank(a) - rank(b) || seen(b).localeCompare(seen(a)));
}

/** Agents at work or heard from are reaching Eavesy, whatever their computer's own connection says. */
export const placeMissing = (place: AgentPlace) => place.computer !== null && !place.computer.connected && !place.agents.some((agent) => agent.active || agent.computer_id === null);
