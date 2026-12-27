import { useEffect, useState } from 'react';
import { Button, Row } from '@/components/launcher/ui';
import { configureAgents, setWorkspaceStdio, type AgentDefault } from '@/lib/desktop/bridge';

const agentNames: Record<AgentDefault['id'],string> = {
  codex: 'Codex', claude: 'Claude Code', 'claude-app': 'Claude app', gemini: 'Gemini CLI', cursor: 'Cursor', openclaw: 'OpenClaw',
};

/** Where an agent's setup stands, in a word or two, and what its button does. */
function agentState(agent: AgentDefault, allowed: boolean): { hint: string; action: 'enable' | 'remove' | null; label: string } {
  if (agent.problem) return { hint: agent.problem, action: agent.configured ? 'remove' : null, label: 'Remove' };
  if (agent.ready) {
    // One set up by hand is ready without being Eavesy's to remove.
    return { hint: allowed ? 'Ready' : 'Added, but Workspace access is off', action: agent.configured ? 'remove' : null, label: 'Remove' };
  }
  return agent.configured ? { hint: 'Needs a repair', action: 'enable', label: 'Repair' } : { hint: 'Not set up', action: 'enable', label: 'Set up' };
}

/** The agents that one press would still set up. */
export function agentsToSetUp(agents: AgentDefault[]): AgentDefault[] {
  return agents.filter((agent) => !agent.ready && !agent.problem);
}

/** The agents found on this Mac, one row each, and what they need to work with Eavesy. */
export function AgentSetup({ active, allowed, onAllowed, onAgents }: { active: boolean; allowed: boolean; onAllowed: (allowed: boolean) => void; /** Told each time the agents are read or change. */ onAgents?: (agents: AgentDefault[]) => void }) {
  const [agents, setAgents] = useState<AgentDefault[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [unread, setUnread] = useState(false);
  const [turnOnError, setTurnOnError] = useState('');
  useEffect(() => { if (agents) onAgents?.(agents); }, [agents, onAgents]);

  // Setup can change outside Eavesy, so it's read again each time you come back.
  useEffect(() => {
    if (!active) return;
    let live = true;
    const read = () => void configureAgents('status', [])
      .then((found) => { if (live) { setAgents(found); setUnread(false); } })
      .catch(() => { if (live) setUnread(true); });
    read();
    window.addEventListener('focus', read);
    return () => { live = false; window.removeEventListener('focus', read); };
  }, [active]);

  const run = async (action: 'enable' | 'remove', ids: AgentDefault['id'][]) => {
    setBusy(true);
    setMessage('');
    setTurnOnError('');
    try {
      const result = await configureAgents(action, ids);
      setAgents(result);
      const done = result.filter((agent) => ids.includes(agent.id) && !agent.problem);
      if (action === 'enable' && done.length && !allowed) {
        try {
          await setWorkspaceStdio(true);
          onAllowed(true);
        } catch {
          // They are set up; only the switch is left, and its button comes up for it.
          setTurnOnError('Couldn’t turn on workspace access. Try again.');
          setMessage('Set up, but workspace access couldn’t be turned on.');
          return;
        }
      }
      const names = new Intl.ListFormat('en').format(done.map((agent) => (agent.id === 'claude-app' ? 'the Claude app' : agentNames[agent.id])));
      if (names && action === 'remove') setMessage(`Removed from ${names}. Restart it to finish.`);
      else if (names) {
        // Claude's app reaches your notes through its own connector instead.
        const signIn = done.some((agent) => agent.id !== 'claude-app') ? ' Sign in when it asks, so it can use your notes.' : '';
        setMessage(`Quit and reopen ${names}.${signIn}`);
      }
    } catch {
      setMessage(action === 'enable' ? 'Setup didn’t finish. Try again.' : 'Couldn’t remove it. Try again.');
      await configureAgents('status', []).then(setAgents).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  const turnOn = async () => {
    setBusy(true);
    setTurnOnError('');
    setMessage('');
    try {
      await setWorkspaceStdio(true);
      onAllowed(true);
    } catch {
      setTurnOnError('Couldn’t turn on workspace access. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const pending = agentsToSetUp(agents ?? []);
  // Set up, yet nothing they ask for would get through.
  const blocked = !allowed && !pending.length && !!agents?.some((agent) => agent.ready);
  const about = !agents
    ? unread ? 'Couldn’t look for agents. Switch to another app and back to try again.' : 'Looking for agents…'
    : agents.length === 0
    ? 'No agents found on this Mac. Eavesy works with Claude, Codex, Gemini CLI, Cursor and OpenClaw.'
    : blocked
      ? 'Workspace access is off, so they can’t ask for a browser or your apps.'
      : pending.length
        ? 'They get a browser, your apps and your notes. Quit an agent before you set it up.'
        : 'They get a browser, your apps and your notes, and ask you first.';
  return (
    <>
      <Row
        label="Use Eavesy in your agents"
        hint={<span role="status">{(blocked ? turnOnError : message) || about}</span>}
      >
        {pending.length > 1 && (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void run('enable', pending.map((agent) => agent.id))}>Set up all</Button>
        )}
        {blocked && <Button variant="primary" size="sm" disabled={busy} onClick={() => void turnOn()}>Turn on</Button>}
      </Row>
      {agents?.map((agent) => {
        const { hint, action, label } = agentState(agent, allowed);
        return (
          <Row key={agent.id} label={agentNames[agent.id]} hint={hint}>
            {action && (
              <Button variant={action === 'remove' ? 'ghost' : pending.length > 1 ? 'outline' : 'primary'} size="sm" disabled={busy}
                aria-label={`${label} ${agentNames[agent.id]}`} onClick={() => void run(action, [agent.id])}>
                {label}
              </Button>
            )}
          </Row>
        );
      })}
    </>
  );
}
