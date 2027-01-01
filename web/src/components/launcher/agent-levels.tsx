import { useEffect, useRef, useState } from 'react';
import { Button, Card, Row, Select, type SelectOption } from '@/components/launcher/ui';
import { agentLevels, setAgentLevel, type AgentAccess, type AgentLevel } from '@/lib/desktop/bridge';

const levels: readonly SelectOption<AgentLevel>[] = [
  { value: 'ask', label: 'Ask first' },
  { value: 'big_steps', label: 'Ask before big steps' },
  { value: 'full', label: 'Full access' },
];

const about: Record<AgentLevel, string> = {
  ask: 'Asks before it uses an app, and before each step that changes something.',
  big_steps: 'Asks before it sends, deletes or pays, before it uses an app like Terminal or a password manager, and when Eavesy can’t tell what a click does.',
  full: 'It can use any app without asking: read and send your mail and messages, see your passwords, run commands, change settings and spend money.',
};

/** What an agent may do at this level, and anything that changes how long that holds. */
export function levelHint(agent: Pick<AgentAccess, 'lasts' | 'stopped'>, level: AgentLevel): string {
  if (level === 'ask') return about.ask;
  if (agent.stopped) return 'You stopped it, so its next request asks first.';
  if (agent.lasts === 'always') return about[level];
  return `${about[level]} This lasts until ${agent.lasts === 'eavesy' ? 'Eavesy' : 'it or Eavesy'} quits.`;
}

/** How much each agent may do in your apps without asking, one row per agent. */
export function AgentLevels({ active }: { active: boolean }) {
  const [agents, setAgents] = useState<AgentAccess[] | null>(null);
  // The choice being confirmed, so its row says what it means while your Mac asks for a password.
  const [pending, setPending] = useState<{ id: string; level: AgentLevel } | null>(null);
  const [problem, setProblem] = useState<{ id: string | null; text: string } | null>(null);
  // Only the latest answer counts: the password prompt takes focus, which reads the list again.
  const latest = useRef(0);

  useEffect(() => {
    if (!active) return;
    let live = true;
    const read = () => {
      const turn = ++latest.current;
      void agentLevels()
        .then((found) => {
          if (!live || turn !== latest.current) return;
          setAgents(found);
          setProblem((now) => (now?.id === null ? null : now));
        })
        .catch(() => {
          if (live && turn === latest.current) setProblem({ id: null, text: 'Couldn’t read what each agent may do. Reopen Settings to try again.' });
        });
    };
    read();
    window.addEventListener('focus', read);
    return () => {
      live = false;
      window.removeEventListener('focus', read);
    };
  }, [active]);

  const choose = async (id: string, level: AgentLevel) => {
    setPending({ id, level });
    setProblem(null);
    try {
      const found = await setAgentLevel(id, level);
      latest.current++;
      setAgents(found);
    } catch (error) {
      setProblem({ id, text: typeof error === 'string' ? error : 'Couldn’t change that. Try again.' });
      // It can fail after the level has already gone down for this run.
      const turn = ++latest.current;
      await agentLevels().then((found) => { if (turn === latest.current) setAgents(found); }).catch(() => {
        if (turn === latest.current) setProblem({ id, text: 'Couldn’t change that, and what’s shown may be out of date. Reopen Settings to check.' });
      });
    } finally {
      setPending(null);
    }
  };

  const listProblem = problem?.id === null ? problem.text : '';
  return (
    <Card title="What agents may do in your apps">
      <div className="ev-set-body">
        {listProblem && <p role="alert" className="ev-set-hint">{listProblem}</p>}
        {agents?.length === 0 && !listProblem && <p className="ev-set-hint">An agent shows up here after it first asks to use one of your apps.</p>}
        {agents?.map((agent) => {
          const level = pending?.id === agent.id ? pending.level : agent.level;
          return (
            <Row
              key={agent.id}
              label={agent.name}
              hint={(
                <>
                  {levelHint(pending?.id === agent.id ? { ...agent, stopped: false } : agent, level)}
                  {problem?.id === agent.id && <span role="alert" className="block">{problem.text}</span>}
                </>
              )}
            >
              {agent.stopped && agent.level !== 'ask' && (
                <Button variant="outline" size="sm" disabled={!!pending} aria-label={`Resume ${agent.name}`} onClick={() => void choose(agent.id, agent.level)}>Resume</Button>
              )}
              <Select label={`What ${agent.name} may do`} value={level} options={levels} disabled={!!pending} onChange={(next) => void choose(agent.id, next)} />
            </Row>
          );
        })}
      </div>
    </Card>
  );
}
