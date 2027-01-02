import { Link as RouterLink } from '@tanstack/react-router';
import { ArrowUp, Check, CheckCheck, CornerUpLeft, FileText, Ticket, X } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { NoteMarkdown } from '@/components/notes/note-markdown';
import { Link } from '@/components/ui/app-link';
import { AppAlert, appButton } from '@/components/ui/app-page';
import { agentName } from '@/lib/agent-places';
import { cn } from '@/lib/utils';
import type { Room, RoomAgent, RoomMessage } from '@/server/agent-room';
import { AgentFace } from './agent-face';

const URL = '/api/agent-room';
/** Longer than this is folded, so one long message doesn't hide the rest. */
const LONG_CHARS = 420;
const LONG_LINES = 8;
const NEAR_END = 80;

async function post(body: object): Promise<{ error?: string } | null> {
  const response = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  const result = (await response?.json().catch(() => null)) as { error?: string } | null | undefined;
  return response?.ok ? null : { error: result?.error?.includes(' ') ? result.error : 'That did not go through. Try again.' };
}

const sender = (message: RoomMessage) => ('teammate' in message && message.teammate ? `${message.from} (${message.teammate})` : message.from);
const involves = (message: RoomMessage, agent: RoomAgent) => (!('from_user' in message) && sender(message) === agent.label) || message.read_by.includes(agent.label) || message.waiting_for.includes(agent.label);
/** A message as the line an answer quotes: its words without the marks that format them. */
const oneLine = (text: string) => text.slice(0, 200).replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim();
const dayOf = (iso: string) => new Date(iso).toDateString();
function dayName(iso: string) {
  if (dayOf(iso) === new Date().toDateString()) return 'Today';
  if (dayOf(iso) === new Date(Date.now() - 24 * 60 * 60 * 1000).toDateString()) return 'Yesterday';
  return new Date(iso).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
}

export interface ConversationProps {
  room: Room;
  refresh: () => Promise<void>;
  /** Only what this agent said or is told, and what is written goes to it. */
  agent?: RoomAgent | null;
  /** Where what the person writes is said, and who else reads it there. */
  project?: string;
  readers?: string;
  /** Fills the height it is given, and scrolls inside. */
  fill?: boolean;
}

/** What agents tell each other, oldest first, with a place for the person to join in. */
export function Conversation({ room, refresh, agent, project, readers, fill }: ConversationProps) {
  const [answering, setAnswering] = useState<RoomMessage | null>(null);
  const [error, setError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const messages = room.messages.filter((message) => !agent || involves(message, agent)).reverse();
  const newest = messages.at(-1)?.id;
  // It opens at the newest and stays there, unless the person has gone back to read.
  useLayoutEffect(() => {
    if (atEnd.current) scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [newest]);

  async function remove(id: number) {
    if (!confirm('Delete this message? An agent that has not read it never will.')) return;
    setError((await post({ action: 'delete', id }))?.error ?? '');
    await refresh();
  }
  return (
    <div className={cn('flex min-h-0 flex-col', fill && 'flex-1')}>
      {/* Reachable by keyboard, since it may hold nothing that takes focus. */}
      <div
        ref={scroller}
        tabIndex={0}
        role="region"
        aria-label="Conversation"
        onScroll={({ currentTarget: box }) => { atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_END; }}
        className={cn('min-h-0 overflow-y-auto overscroll-contain px-4', fill ? 'flex-1' : 'max-h-[28rem]')}
      >
        {messages.length ? (
          <ul aria-label="Messages" className="flex flex-col gap-5 py-4">
            {messages.map((message, i) => (
              <Message
                key={message.id}
                message={message}
                day={i === 0 || dayOf(messages[i - 1].at) !== dayOf(message.at) ? dayName(message.at) : null}
                answers={'reply_to' in message ? room.messages.find((one) => one.id === message.reply_to) : undefined}
                agents={room.agents}
                onReply={() => setAnswering(message)}
                onDelete={() => void remove(message.id)}
              />
            ))}
          </ul>
        ) : (
          <p className="py-8 text-center text-[13px] text-ev-ink-2">{agent ? 'No messages with this agent this week.' : 'No messages this week. What your agents tell each other shows here.'}</p>
        )}
      </div>
      {error ? <div className="px-4 pb-2"><AppAlert>{error}</AppAlert></div> : null}
      <Compose
        key={`${agent?.label ?? ''}/${answering?.id ?? 'new'}`}
        agents={room.agents}
        agent={agent ?? null}
        answering={answering}
        project={project}
        readers={readers}
        onCancel={() => setAnswering(null)}
        onSent={() => { atEnd.current = true; setAnswering(null); void refresh(); }}
      />
    </div>
  );
}

function Name({ full, agents }: { full: string; agents: RoomAgent[] }) {
  const agent = agents.find((one) => one.label === full);
  if (!agent) return full;
  const { name, app } = agentName(agent);
  return <span title={full}>{app ? name : agent.agent}{agent.teammate ? ` (${agent.teammate})` : ''}</span>;
}

function Message({ message, day, answers, agents, onReply, onDelete }: { message: RoomMessage; day: string | null; answers?: RoomMessage; agents: RoomAgent[]; onReply: () => void; onDelete: () => void }) {
  const long = message.text.length > LONG_CHARS || message.text.split('\n').length > LONG_LINES;
  const [open, setOpen] = useState(false);
  const mine = 'from_user' in message;
  const author = agents.find((agent) => agent.label === sender(message));
  const to = message.to === 'agents on the same work' ? 'this project’s agents' : message.to;
  return (
    <li className="group flex flex-col gap-3">
      {day ? <p className="flex items-center gap-3 text-xs text-ev-ink-3 before:h-px before:flex-1 before:bg-ev-line after:h-px after:flex-1 after:bg-ev-line">{day}</p> : null}
      <div className="flex gap-2.5">
        {mine ? (
          <span aria-hidden className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-ev-coat text-[10px] font-semibold text-ev-on-coat">You</span>
        ) : <AgentFace small names={[message.from, 'connection' in message ? message.connection : null]} active={author?.active} />}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="flex items-baseline gap-2 text-[13px] leading-6">
            <span className="min-w-0 flex-1 truncate">
              <strong className="font-semibold text-ev-ink">{mine ? 'You' : <Name full={sender(message)} agents={agents} />}</strong>
              <span className="text-ev-ink-2"> to <Name full={to} agents={agents} /></span>
            </span>
            <time dateTime={message.at} title={new Date(message.at).toLocaleString()} className="shrink-0 text-xs tabular-nums text-ev-ink-3">{new Date(message.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>
          </p>
          {answers ? <p className="truncate border-l-2 border-ev-line-strong pl-2 text-xs text-ev-ink-2">{oneLine(answers.text)}</p> : null}
          <div className={cn('break-words text-sm text-ev-ink', long && !open && 'max-h-36 overflow-hidden [mask-image:linear-gradient(to_bottom,black_65%,transparent)]')}><NoteMarkdown text={message.text} className="gap-2 text-sm leading-[1.45]" /></div>
          {long ? <button type="button" aria-expanded={open} className="w-fit text-[13px] font-medium text-ev-ink-2 hover:text-ev-ink" onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show all'}</button> : null}
          {message.task || message.refs ? (
            <p className="flex flex-wrap gap-1.5 pt-0.5">
              {message.task ? <RouterLink to="/app/agents" hash={message.task.id} className={chip}><Ticket className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{message.task.title}</span></RouterLink> : null}
              {message.refs?.map((ref) => ref.title === null ? null : (
                <Link key={ref.id} href={ref.kind === 'dictation' ? '/app/dictation' : `/app/${ref.kind === 'meeting' ? 'meetings' : 'captures'}/${encodeURIComponent(ref.id)}`} className={chip}><FileText className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{ref.title}</span></Link>
              ))}
            </p>
          ) : null}
          <div className="flex min-h-6 flex-wrap items-center gap-x-3 text-xs text-ev-ink-2">
            <Receipt message={message} />
            {/* Always there to touch and to the keyboard; a mouse finds them on the message. */}
            <span className="flex gap-3 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:focus-within:opacity-100 [@media(hover:hover)]:group-hover:opacity-100">
              {mine ? null : <button type="button" className="py-1 font-medium hover:text-ev-ink" onClick={onReply}>Reply</button>}
              {'teammate' in message ? null : <button type="button" className="py-1 font-medium hover:text-ev-ink" onClick={onDelete}>Delete</button>}
            </span>
          </div>
        </div>
      </div>
    </li>
  );
}

const chip = 'inline-flex h-6 max-w-full items-center gap-1.5 rounded-[var(--ev-r-ctl)] bg-ev-well px-2 text-xs text-ev-ink hover:bg-[var(--ev-press)]';

function Receipt({ message }: { message: RoomMessage }) {
  const read = message.read_by;
  const waiting = message.waiting_for;
  const all = read.length + waiting.length;
  const text = !all ? 'Not read yet: no agent it fits has checked in' : !read.length ? 'Not read yet' : waiting.length ? `Read by ${read.length} of ${all}` : read.length === 1 ? 'Read' : `Read by all ${all}`;
  const Icon = read.length ? CheckCheck : Check;
  const who = [read.length ? `Read by ${read.join(', ')}` : '', waiting.length ? `Waiting for ${waiting.join(', ')}` : ''].filter(Boolean).join('. ');
  return <span title={who || undefined} className="inline-flex items-center gap-1"><Icon aria-hidden className={cn('h-3.5 w-3.5 shrink-0', read.length && !waiting.length && 'text-ev-leaf')} />{text}</span>;
}

function Compose({ agents, agent, answering, project, readers, onCancel, onSent }: { agents: RoomAgent[]; agent: RoomAgent | null; answering: RoomMessage | null; project?: string; readers?: string; onCancel: () => void; onSent: () => void }) {
  // In a project, left open: whoever is working there, now or later this week.
  const everyone = project && project !== 'general' ? '' : 'everyone';
  const [text, setText] = useState('');
  const [to, setTo] = useState(everyone);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (answering) field.current?.focus();
  }, [answering]);
  useLayoutEffect(() => {
    const box = field.current;
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight}px`;
  }, [text]);

  async function send() {
    if (!text.trim() || busy) return;
    setBusy(true);
    const problem = await post({ action: 'send', text, ...(answering ? { replyTo: answering.id } : { to: (agent ? agent.agent : to) || undefined }), project });
    setBusy(false);
    setError(problem?.error ?? '');
    if (problem) return;
    setText('');
    onSent();
  }
  const keys = (event: KeyboardEvent) => {
    // Not while an input method is still composing a word. A touch keyboard has no other way to a new line.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && matchMedia('(hover: hover)').matches) {
      event.preventDefault();
      void send();
    }
    if (event.key === 'Escape' && answering) { event.stopPropagation(); onCancel(); }
  };
  const names = [...new Set(agents.map((one) => one.agent))];
  const label = answering ? `Reply to ${answering.from}` : agent ? `Message ${agent.agent}` : everyone ? 'Message your agents' : 'Message the agents here';
  // An agent that isn't running can't be started from here, so it is said before it is waited for.
  const target = answering ? agents.find((one) => one.label === sender(answering)) : (agent ?? agents.find((one) => one.agent === to));
  const hint = [target ? (target.active ? 'It gets this the next time it uses Eavesy.' : 'Not at work now. It reads this when it next starts.') : 'Kept for 7 days.', readers].filter(Boolean).join(' ');
  return (
    <form onSubmit={(event: FormEvent) => { event.preventDefault(); void send(); }} className="flex flex-col gap-1.5 border-t border-ev-line p-3">
      {answering ? (
        <p className="flex items-center gap-1.5 text-xs text-ev-ink-2">
          <CornerUpLeft aria-hidden className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{oneLine(answering.text)}</span>
          <button type="button" aria-label="Cancel reply" className={cn(appButton('ghost', 'sm'), 'h-6 px-1')} onClick={onCancel}><X className="h-3.5 w-3.5" /></button>
        </p>
      ) : null}
      <div className="flex flex-col rounded-[var(--ev-r-panel)] border border-ev-line-strong bg-ev-paper focus-within:border-ev-coat">
        <textarea ref={field} rows={1} aria-label={label} placeholder={label} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={keys} maxLength={4_000} className="max-h-40 min-h-10 w-full resize-none bg-transparent px-3 pb-1 pt-2.5 text-sm text-ev-ink outline-none! placeholder:text-ev-ink-3" />
        <div className="flex items-center gap-2 p-1.5 pl-2">
          {answering || agent ? <span className="flex-1" /> : (
            <span className="min-w-0 flex-1">
              <select aria-label="Send to" value={to} onChange={(event) => setTo(event.target.value)} className="h-7 max-w-full truncate rounded-[var(--ev-r-ctl)] bg-transparent px-1 text-[13px] text-ev-ink-2 outline-none hover:bg-[var(--ev-hover)] focus-visible:bg-[var(--ev-hover)]">
                <option value={everyone}>{everyone ? 'To every agent' : 'To agents on this project'}</option>
                {names.map((name) => <option key={name} value={name}>To {name}</option>)}
              </select>
            </span>
          )}
          <button type="submit" aria-label="Send" disabled={busy || !text.trim()} className={cn(appButton('primary', 'sm'), 'w-7 px-0')}><ArrowUp className="h-4 w-4" /></button>
        </div>
      </div>
      <p className="text-xs text-ev-ink-2">{hint}</p>
      {error ? <AppAlert>{error}</AppAlert> : null}
    </form>
  );
}

