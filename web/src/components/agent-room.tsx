import { useCallback, useEffect, useRef, useState } from 'react';
import { AgentFace, AtWork } from '@/components/agents/agent-face';
import { Conversation, type ConversationProps } from '@/components/agents/conversation';
import { appHeading as heading } from '@/components/ui/app-page';
import { agentKey, agentName } from '@/lib/agent-places';
import { ago } from '@/lib/ago';
import type { Room, RoomAgent } from '@/server/agent-room';

const REFRESH_MS = 5_000;
const URL = '/api/agent-room';

/** Who is at work and what they say to each other: everywhere, or in one project (its id, or `general`). */
export function useRoom(project?: string) {
  const [room, setRoom] = useState<Room | null>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++latest.current;
    try {
      const response = await fetch(project ? `${URL}?project=${encodeURIComponent(project)}` : URL, { cache: 'no-store' });
      if (!response.ok) throw new Error('failed');
      const next = await response.json<Room>();
      // An answer from before a message was sent or deleted would undo it on screen.
      if (latest.current !== request) return;
      setRoom(next);
      setFailed(false);
    } catch {
      if (latest.current === request) setFailed(true);
    }
  }, [project]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => document.visibilityState === 'visible' && void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);
  return { room, failed, refresh };
}

/** The agents of one project, in the narrow column next to it. */
export function RoomAgents({ agents }: { agents: RoomAgent[] }) {
  return (
    <section className="grid gap-2">
      <h2 className={heading}>Agents</h2>
      {agents.length ? (
        <ul aria-label="Agents" className="flex flex-col gap-3 pt-1">
          {agents.map((agent) => {
            const { name, app } = agentName(agent);
            return (
              <li key={agentKey(agent)} className="flex gap-2.5">
                <AgentFace small names={[agent.agent, agent.connection]} active={agent.active} />
                <span className="min-w-0 flex-1 text-[13px]">
                  <span title={agent.agent} className="block truncate font-medium text-ev-ink">{name}</span>
                  {agent.doing ? <span className="line-clamp-2 text-ev-ink-2">{agent.doing}</span> : null}
                  <span className="flex flex-wrap gap-x-1.5 text-ev-ink-3">{[app, agent.computer, agent.teammate].filter(Boolean).join(' · ')}</span>
                  {agent.active ? <AtWork /> : <span className="text-ev-ink-3">Last seen {ago(agent.last_seen)}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-sm text-ev-ink-2">None this week.</p>
      )}
    </section>
  );
}

/** What the agents of one project tell each other. */
export function RoomMessages(props: Omit<ConversationProps, 'agent' | 'fill'>) {
  return (
    <section className="grid gap-2">
      <h2 className={heading}>Messages</h2>
      <div className="overflow-hidden rounded-[var(--ev-r-panel)] border border-ev-line-strong"><Conversation {...props} /></div>
    </section>
  );
}
