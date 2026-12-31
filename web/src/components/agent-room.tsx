import { Link as RouterLink } from '@tanstack/react-router';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { NoteMarkdown } from '@/components/notes/note-markdown';
import { Link } from '@/components/ui/app-link';
import { AppAlert, appButton, appInput } from '@/components/ui/app-page';
import { cn } from '@/lib/utils';
import type { Room, RoomAgent, RoomMessage } from '@/server/agent-room';

const REFRESH_MS = 5_000;
const FEW = 5;
const URL = '/api/agent-room';
const heading = 'font-round text-[15px] font-bold text-ev-ink';
const panel = 'divide-y divide-ev-line overflow-hidden rounded-[var(--ev-r-panel)] bg-ev-raised shadow-[0_0_0_0.5px_var(--ev-line-strong)]';

const when = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

async function post(body: object): Promise<{ error?: string } | null> {
  const response = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  const result = (await response?.json().catch(() => null)) as { error?: string } | null | undefined;
  return response?.ok ? null : { error: result?.error?.includes(' ') ? result.error : 'That did not go through. Try again.' };
}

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

/** Who is at work and what they tell each other, with a way for the person to join in. */
export function AgentRoom({ onLoaded }: { onLoaded: (loaded: boolean) => void }) {
  const { room, failed, refresh } = useRoom();
  // The page around it keeps its scroll place, which it can only find once this has its height.
  const loaded = room !== null || failed;
  useEffect(() => {
    onLoaded(loaded);
    return () => onLoaded(false);
  }, [loaded, onLoaded]);

  if (!room) return failed ? <AppAlert>Could not load your agents. Trying again.</AppAlert> : null;
  return (
    <>
      <RoomAgents agents={room.agents} empty="No agent has checked in this week. Connected agents with write access do it when they start work, or ask one to “check in with Eavesy”." />
      <RoomMessages room={room} refresh={refresh} />
    </>
  );
}

/** `beside`: in the narrow column next to a project, which is then not named again. */
export function RoomAgents({ agents, empty, beside }: { agents: RoomAgent[]; empty: string; beside?: boolean }) {
  return (
    <section className="grid gap-2">
      {/* On the Agents page the title already says Agents. */}
      <h2 className={heading}>{beside ? 'Agents' : 'Checked in'}</h2>
      {agents.length ? (
        <ul aria-label="Agents" className={panel}>{agents.map((agent) => <Agent key={`${agent.teammate ?? ''}/${agent.connection}/${agent.agent}`} agent={agent} beside={beside} />)}</ul>
      ) : (
        <p className="text-sm text-ev-ink-2">{empty}</p>
      )}
    </section>
  );
}

/** `project` is where what the person writes is said, and `readers` who else reads it there. */
export function RoomMessages({ room, refresh, project, readers }: { room: Room; refresh: () => Promise<void>; project?: string; readers?: string }) {
  const [all, setAll] = useState(false);
  const [answering, setAnswering] = useState<RoomMessage | null>(null);
  const [error, setError] = useState('');
  const messages = all ? room.messages : room.messages.slice(0, FEW);
  async function remove(id: number) {
    if (!confirm('Delete this message? An agent that has not read it never will.')) return;
    setError((await post({ action: 'delete', id }))?.error ?? '');
    await refresh();
  }
  return (
    <section className="grid gap-3">
      <h2 className={heading}>Messages</h2>
      {messages.length ? (
        <ul aria-label="Messages" className={panel}>
          {messages.map((message) => (
            <li key={message.id} className="grid gap-1 px-4 py-3 text-sm">
              <p className="break-words text-ev-ink-2">
                <strong className="text-ev-ink">{message.from}</strong>
                {'from_user' in message ? ' (you)' : 'teammate' in message && message.teammate !== message.from ? ` (${message.teammate})` : ''} to {message.to} · {when(message.at)}
              </p>
              <div className="break-words text-ev-ink"><NoteMarkdown text={message.text} /></div>
              {message.task || message.refs ? (
                <p className="flex flex-wrap gap-x-3 gap-y-1">
                  {message.task ? <RouterLink to="/app/agents" hash={message.task.id} className="underline">Task: {message.task.title}</RouterLink> : null}
                  {message.refs?.map((ref) => ref.title === null ? null : (
                    <Link key={ref.id} href={ref.kind === 'dictation' ? '/app/dictation' : `/app/${ref.kind === 'meeting' ? 'meetings' : 'captures'}/${encodeURIComponent(ref.id)}`} className="underline">{ref.title}</Link>
                  ))}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2 text-xs text-ev-ink-2">
                <span>{message.read_by.length ? `Read by ${message.read_by.join(', ')}` : 'Not read yet'}</span>
                {'from_user' in message ? null : <button type="button" className={appButton('ghost', 'sm')} onClick={() => setAnswering(message)}>Reply</button>}
                {'teammate' in message ? null : <button type="button" className={appButton('ghost', 'sm')} onClick={() => void remove(message.id)}>Delete</button>}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {room.messages.length > FEW ? <button type="button" className={cn(appButton('ghost', 'sm'), 'justify-self-start')} onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${room.messages.length}`}</button> : null}
      {error ? <AppAlert>{error}</AppAlert> : null}
      <Compose key={answering?.id ?? 'new'} agents={room.agents} answering={answering} project={project} readers={readers} onDone={() => { setAnswering(null); void refresh(); }} />
    </section>
  );
}

function Agent({ agent, beside }: { agent: RoomAgent; beside?: boolean }) {
  const place = [agent.computer && !agent.agent.toLowerCase().includes(agent.computer.toLowerCase()) ? agent.computer : null, beside ? agent.workspace : (agent.project ?? agent.workspace)].filter(Boolean).join(' · ');
  return (
    <li className={cn('flex flex-col items-start gap-1.5 px-4 py-3', !beside && 'sm:flex-row sm:items-center sm:justify-between sm:gap-4')}>
      <span className="min-w-0 max-w-full">
        <span className="block truncate font-round text-[15px] font-bold text-ev-ink">{agent.agent}{agent.teammate ? ` · ${agent.teammate}` : ''}</span>
        <span className="block break-words text-[13px] text-ev-ink-2">{[agent.doing, place].filter(Boolean).join(' · ') || 'Did not say what it is doing'}</span>
      </span>
      <span className={cn('shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold', agent.active ? 'bg-ev-leaf-soft text-ev-leaf' : 'bg-ev-well text-ev-ink-2')}>
        {agent.active ? 'At work' : `Last seen ${when(agent.last_seen)}`}
      </span>
    </li>
  );
}

function Compose({ agents, answering, project, readers, onDone }: { agents: RoomAgent[]; answering: RoomMessage | null; project?: string; readers?: string; onDone: () => void }) {
  // In a project, left open: whoever is working there, now or later this week.
  const everyone = project && project !== 'general' ? '' : 'everyone';
  const [text, setText] = useState('');
  const [to, setTo] = useState(everyone);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    const problem = await post({ action: 'send', text, ...(answering ? { replyTo: answering.id } : { to: to || undefined }), project });
    setBusy(false);
    setError(problem?.error ?? '');
    if (problem) return;
    setText('');
    onDone();
  }
  const names = [...new Set(agents.map((agent) => agent.agent))];
  return (
    <form onSubmit={(event) => void submit(event)} className="grid gap-3">
      <label className="grid gap-1 text-sm font-bold text-ev-ink">
        {answering ? `Reply to ${answering.from}` : everyone ? 'Message your agents' : 'Message the agents here'}
        <textarea value={text} onChange={(event) => setText(event.target.value)} maxLength={4_000} autoFocus={answering !== null} className={cn(appInput, 'h-auto min-h-20 py-2 font-normal')} />
        <span className="text-xs font-normal text-ev-ink-2">An agent is told the next time it uses Eavesy. Messages are kept for 7 days.{readers ? ` ${readers}` : ''}</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        {answering ? (
          <button type="button" className={appButton('ghost')} onClick={onDone}>Cancel</button>
        ) : (
          <select aria-label="Send to" value={to} onChange={(event) => setTo(event.target.value)} className={cn(appInput, 'w-auto max-w-full font-normal')}>
            <option value={everyone}>{everyone ? 'Every agent' : 'Agents on this project'}</option>
            {names.map((name) => <option key={name}>{name}</option>)}
          </select>
        )}
        <button type="submit" disabled={busy || !text.trim()} className={appButton('primary')}>{busy ? 'Sending…' : 'Send'}</button>
      </div>
      {error ? <AppAlert>{error}</AppAlert> : null}
    </form>
  );
}
