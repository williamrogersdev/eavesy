import { createFileRoute, Link as RouterLink, useLocation, useNavigate } from '@tanstack/react-router';
import { ArrowLeft, ListChecks, Plus } from 'lucide-react';
import { type FormEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AgentRoom } from '@/components/agent-room';
import { Computers } from '@/components/computers';
import { NoteMarkdown } from '@/components/notes/note-markdown';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppEmptyState, AppPage, AppPageHeader, appButton, appInput } from '@/components/ui/app-page';
import { appContent, placeOf, restoresItself, showing, visitKey } from '@/lib/scroll-places';
import { cn } from '@/lib/utils';
import type { TaskDetail, TaskEntry, TaskSummary } from '@/server/agent-tasks';

export const Route = createFileRoute('/app/agents')({ component: AgentsPage });

const REFRESH_MS = 5_000;
const FILTERS = [
  { status: 'unfinished', label: 'Unfinished' },
  { status: 'finished', label: 'Finished' },
] as const;
type Filter = (typeof FILTERS)[number]['status'];

const KIND_LABEL: Record<TaskEntry['kind'], string> = {
  created: 'created this',
  claimed: 'took it',
  note: 'commented',
  progress: 'made progress',
  blocked: 'is blocked',
  handoff: 'handed it on',
  released: 'released it',
  done: 'finished it',
  cancelled: 'cancelled it',
  reopened: 'reopened it',
  subtask: 'updated a part of this',
};

class RequestError extends Error {}

async function api<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
  const result = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !result) throw new RequestError(result?.error && result.error.includes(' ') ? result.error : 'Eavesy could not do that. Try again.');
  return result;
}

/** One state in words, with who has it: colour only repeats it. */
function state(task: TaskSummary): { text: string; tone: string } {
  if (task.status === 'done') return { text: 'Done', tone: 'bg-ev-leaf-soft text-ev-leaf' };
  if (task.status === 'cancelled') return { text: 'Cancelled', tone: 'bg-ev-well text-ev-ink-2' };
  if (task.holder && task.claimable) return { text: `${task.holder} went quiet`, tone: 'bg-ev-warn-soft text-ev-warn-ink' };
  if (task.status === 'blocked') return { text: `${task.holder ?? 'An agent'} is blocked`, tone: 'bg-ev-warn-soft text-ev-warn-ink' };
  if (task.status === 'working') return { text: `${task.holder ?? 'An agent'} is working`, tone: 'bg-ev-coat-soft text-ev-coat' };
  return { text: task.for_agent ? `Waiting for ${task.for_agent}` : 'Waiting for an agent', tone: 'bg-ev-well text-ev-ink' };
}

function Status({ task }: { task: TaskSummary }) {
  const { text, tone } = state(task);
  return <span className={cn('inline-block max-w-full truncate rounded-full px-2.5 py-0.5 text-xs font-bold', tone)}>{text}</span>;
}

const when = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function AgentsPage() {
  const [filter, setFilter] = useState<Filter>('unfinished');
  const [list, setList] = useState<{ filter: Filter; tasks: TaskSummary[]; more: boolean } | null>(null);
  // What is open, and by which visit: null until mounted, since the server knows neither.
  const [{ selected, visit }, setShown] = useState<{ selected: string; visit: string | null }>({ selected: '', visit: null });
  const [roomLoaded, setRoomLoaded] = useState(false);
  const [computersLoaded, setComputersLoaded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await api<{ tasks: TaskSummary[]; more: boolean }>(`/api/agent-tasks?status=${filter}`);
      if (latest.current !== request) return;
      setList({ filter, ...next });
      setFailed(false);
    } catch {
      if (latest.current === request) setFailed(true);
    }
  }, [filter]);

  // The open task is in the address, so a link an agent gives opens it and Back closes it. It is asked of
  // the router, since following a link inside the app fires no hashchange, and only once mounted, since
  // the server never sees a hash.
  const navigate = useNavigate();
  // While another page loads, the address is already that page's: this one stays as it is until then. It
  // also stays for a place in the page, which is no task.
  const isView = ({ pathname, hash: to }: { pathname: string; hash: string }) => restoresItself({ pathname }) && (!to || to.startsWith('tsk_'));
  const hash = useLocation({ select: (location) => (isView(location) ? location.hash : null) });
  const key = useLocation({ select: (location) => (isView(location) ? visitKey(location) : null) });
  useEffect(() => {
    if (hash !== null) setShown({ selected: hash, visit: key });
  }, [hash, key]);
  // Where the list was left, for "All agent work" to return to.
  const leftAt = useRef(0);
  useEffect(() => {
    // Again on the way back from a task, which may have been changed there.
    if (selected) return;
    void refresh();
    const timer = setInterval(() => document.visibilityState === 'visible' && void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh, selected]);

  const open = (id: string) => {
    if (!selected) leftAt.current = appContent()?.scrollTop ?? 0;
    void navigate({ to: '/app/agents', hash: id });
  };
  const [returning, setReturning] = useState(false);
  useEffect(() => setReturning(false), [visit]);
  const tasks = list?.filter === filter ? list.tasks : null;

  if (selected) {
    return (
      <AppPage width="reading">
        <TaskView key={selected} id={selected} visit={visit} onOpen={open} onBack={() => { setReturning(true); open(''); }} />
      </AppPage>
    );
  }
  return (
    <AppPage width="reading">
      <KeepPlace key={visit} visit={visit} ready={list !== null && roomLoaded && computersLoaded} otherwise={returning ? leftAt.current : 0} />
      <AppPageHeader
        title="Agent work"
        description="Your computers, who is working on what, what your agents tell each other, and the tasks they share."
        action={
          creating ? null : (
            <button type="button" className={appButton('primary')} onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4" /> New task
            </button>
          )
        }
      />
      {creating ? <NewTask onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); open(id); }} /> : null}
      <Computers onLoaded={setComputersLoaded} />
      <AgentRoom onLoaded={setRoomLoaded} />
      <h2 className="font-round text-[15px] font-bold text-ev-ink">Tasks</h2>
      <div role="group" aria-label="Show" className="flex gap-2">
        {FILTERS.map(({ status, label }) => (
          <button key={status} type="button" aria-pressed={filter === status} onClick={() => setFilter(status)} className={cn(appButton(filter === status ? 'secondary' : 'ghost'), filter === status && 'bg-ev-coat-soft text-ev-coat')}>
            {label}
          </button>
        ))}
      </div>
      {failed ? <AppAlert>Could not load your agents’ tasks. Trying again.</AppAlert> : null}
      {tasks?.length === 0 ? (
        <AppEmptyState
          icon={<ListChecks />}
          title={filter === 'finished' ? 'Nothing finished yet' : 'No open tasks'}
          description={
            filter === 'finished'
              ? 'Finished and cancelled tasks stay here with their history.'
              : 'Ask one of your connected agents to split up or hand off work with Eavesy shared tasks, or add a task for one to pick up.'
          }
        />
      ) : null}
      {!tasks && !failed ? <p role="status" className="text-sm text-ev-ink-2">Loading tasks…</p> : null}
      {tasks?.length ? <TaskList tasks={tasks} label="Tasks" onOpen={open} /> : null}
      {list?.more && tasks?.length ? <p className="text-sm text-ev-ink-2">Showing the 50 most recent tasks.</p> : null}
    </AppPage>
  );
}

/** Opens what it is shown with at the top, or, on the way back, where it was left, once its content is there to scroll. */
function KeepPlace({ visit, ready, otherwise = 0 }: { visit: string | null; ready: boolean; otherwise?: number }) {
  const [start] = useState(() => (visit === null ? 0 : (placeOf(visit) ?? otherwise)));
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (visit === null) return;
    const content = appContent();
    if (!opened.current) content?.scrollTo({ top: ready ? start : 0 });
    // Someone who has moved on while it loaded, to write a new task say, is left where they are.
    else if (ready && start && !content?.scrollTop) content?.scrollTo({ top: start });
    opened.current = true;
    return showing(visit, ready);
  }, [ready, visit, start]);
  return null;
}

function TaskList({ tasks, label, onOpen }: { tasks: TaskSummary[]; label: string; onOpen: (id: string) => void }) {
  return (
    <ul aria-label={label} className="divide-y divide-ev-line overflow-hidden rounded-[var(--ev-r-panel)] bg-ev-raised shadow-[0_0_0_0.5px_var(--ev-line-strong)]">
      {tasks.map((task) => (
        <li key={task.id}>
          <button type="button" onClick={() => onOpen(task.id)} className="flex min-h-14 w-full flex-col items-start gap-1.5 px-4 py-3 text-left hover:bg-[var(--ev-hover)] sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <span className="min-w-0 max-w-full">
              <span className="block truncate font-round text-[15px] font-bold text-ev-ink">{task.title}</span>
              <span className="block truncate text-[13px] text-ev-ink-2">
                From {task.created_by}{task.project ? ` · ${task.project}` : ''} · Updated {when(task.updated_at)}
              </span>
            </span>
            <span className="min-w-0 max-w-full sm:max-w-[45%]"><Status task={task} /></span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="grid gap-1 text-sm font-bold text-ev-ink">
      {label}
      {children}
      {hint ? <span className="text-xs font-normal text-ev-ink-2">{hint}</span> : null}
    </label>
  );
}
const area = cn(appInput, 'h-auto min-h-24 py-2 font-normal');

function NewTask({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const task = await api<TaskSummary>('/api/agent-tasks', { action: 'create', title: form.get('title'), brief: form.get('brief'), forAgent: form.get('forAgent') || undefined });
      onCreated(task.id);
    } catch (cause) {
      setError(cause instanceof RequestError ? cause.message : 'Could not create the task. Try again.');
      setBusy(false);
    }
  }
  return (
    <form onSubmit={(event) => void submit(event)} className="grid gap-4 rounded-[var(--ev-r-panel)] bg-ev-raised p-4 shadow-[0_0_0_0.5px_var(--ev-line-strong)]">
      <Field label="Task"><input name="title" required maxLength={160} autoFocus className={cn(appInput, 'font-normal')} /></Field>
      <Field label="Details" hint="The goal, what is already known, and what finished looks like."><textarea name="brief" required maxLength={20_000} className={area} /></Field>
      <Field label="Meant for (optional)" hint="An agent’s name, such as Codex. Any agent can still take it."><input name="forAgent" maxLength={60} className={cn(appInput, 'font-normal')} /></Field>
      {error ? <AppAlert>{error}</AppAlert> : null}
      <p className="text-xs text-ev-ink-2">Agents don’t start by themselves. Ask one to look at its Eavesy shared tasks.</p>
      <div className="flex gap-2">
        <button type="submit" disabled={busy} className={appButton('primary')}>{busy ? 'Adding…' : 'Add task'}</button>
        <button type="button" onClick={onClose} className={appButton('ghost')}>Cancel</button>
      </div>
    </form>
  );
}

function TaskView({ id, visit, onOpen, onBack }: { id: string; visit: string | null; onOpen: (id: string) => void; onBack: () => void }) {
  const [task, setTask] = useState<TaskDetail | null>(null);
  const [older, setOlder] = useState<{ log: TaskEntry[]; before?: number } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [comment, setComment] = useState('');
  const [confirming, setConfirming] = useState<'cancel' | 'delete' | null>(null);
  const url = `/api/agent-tasks?id=${encodeURIComponent(id)}`;

  const refresh = useCallback(async () => {
    try {
      setTask(await api<TaskDetail>(url));
    } catch (cause) {
      setError(cause instanceof RequestError ? cause.message : 'Could not load this task. Trying again.');
      return;
    }
    setError('');
  }, [url]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => document.visibilityState === 'visible' && void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  async function act(action: 'note' | 'release' | 'cancel' | 'reopen' | 'delete', text?: string) {
    setBusy(true);
    try {
      await api('/api/agent-tasks', { action, id, ...(text ? { text } : {}), ...(action === 'release' && task?.holder ? { holder: task.holder } : {}) });
      if (action === 'delete') return onBack();
      if (text) setComment('');
      setConfirming(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof RequestError ? cause.message : 'That did not go through. Try again.');
    } finally {
      setBusy(false);
    }
  }
  async function loadOlder(before: number) {
    try {
      const page = await api<TaskDetail>(`${url}&before=${before}`);
      setOlder((current) => ({ log: [...page.log, ...(current?.log ?? [])], before: page.earlier_before }));
    } catch {
      setError('Could not load earlier history. Try again.');
    }
  }

  const back = (
    <button type="button" onClick={onBack} className={cn(appButton('ghost'), 'self-start')}>
      <ArrowLeft className="h-4 w-4" /> All agent work
    </button>
  );
  const place = <KeepPlace key={visit} visit={visit} ready={task !== null} />;
  if (!task) return <>{place}{back}{error ? <AppAlert>{error}</AppAlert> : <p role="status" className="text-sm text-ev-ink-2">Loading task…</p>}</>;

  const finished = task.status === 'done' || task.status === 'cancelled';
  // The newest page moves on as entries arrive, so what it shares with the older pages is shown once.
  const bySeq = new Map([...(older?.log ?? []), ...task.log].map((entry) => [entry.seq, entry]));
  const log = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const before = older ? older.before : task.earlier_before;
  const message = comment.trim();
  return (
    <>
      {place}
      {back}
      <header className="flex flex-col items-start gap-2">
        <h1 className="max-w-full break-words font-round text-[26px] font-extrabold tracking-tight text-ev-ink">{task.title}</h1>
        <Status task={task} />
        <p className="text-sm text-ev-ink-2">
          From {task.created_by} · {when(task.created_at)}{task.project ? ` · ${task.project}` : ''}{task.workspace ? ` · in ${task.workspace}` : ''}
          {task.parent_id ? <> · <RouterLink to="/app/agents" hash={task.parent_id} className="underline">Part of a larger task</RouterLink></> : null}
        </p>
      </header>
      {error ? <AppAlert>{error}</AppAlert> : null}
      <section aria-label="Details" className="rounded-[var(--ev-r-panel)] bg-ev-well px-4 py-3 text-sm text-ev-ink"><NoteMarkdown text={task.brief} /></section>
      <Standing task={task} />
      {task.subtasks.length ? (
        <section className="grid gap-2">
          <h2 className="font-round text-[15px] font-bold text-ev-ink">Parts</h2>
          <TaskList tasks={task.subtasks} label="Parts" onOpen={onOpen} />
        </section>
      ) : null}
      <section className="grid gap-3">
        <h2 className="font-round text-[15px] font-bold text-ev-ink">History</h2>
        {before ? <button type="button" className={cn(appButton('secondary', 'sm'), 'justify-self-start')} onClick={() => void loadOlder(before)}>Show earlier</button> : null}
        <ol className="grid gap-4 border-l-2 border-ev-line pl-4">
          {log.map((entry) => (
            <li key={entry.seq} className="grid gap-1 text-sm">
              <p className="text-ev-ink-2">
                <strong className="text-ev-ink">{entry.agent}</strong>
                {/* An agent picks its own name; the connection is the one the person approved. */}
                {entry.person ? ' (you)' : entry.teammate && entry.teammate !== entry.agent ? ` (${entry.teammate})` : ''}{!entry.connection || entry.connection === entry.agent ? '' : ` through ${entry.connection}`} {KIND_LABEL[entry.kind]} · {when(entry.at)}
              </p>
              {entry.kind === 'created' || (entry.kind === 'claimed' && entry.text === 'Claimed.') ? null : <div className="break-words text-ev-ink"><NoteMarkdown text={entry.text} /></div>}
              {entry.refs?.length ? (
                <ul aria-label="Linked items" className="flex flex-wrap gap-2">
                  {entry.refs.map((ref) => <li key={ref.id}><LinkedItem item={ref} /></li>)}
                </ul>
              ) : null}
            </li>
          ))}
        </ol>
      </section>
      <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (message) void act('note', message); }}>
        <Field label="Comment for the agents" hint="An agent sees this the next time it reads the task."><textarea value={comment} onChange={(event) => setComment(event.target.value)} maxLength={8_000} className={area} /></Field>
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy || !message} className={appButton('primary')}>Comment</button>
          {task.holder ? <button type="button" disabled={busy} className={appButton('secondary')} onClick={() => void act('release', message)}>Free it for another agent</button> : null}
          {finished ? <button type="button" disabled={busy} className={appButton('secondary')} onClick={() => void act('reopen', message)}>Reopen</button> : null}
          {confirming || (finished && 'created_by_teammate' in task) ? null : (
            <button type="button" disabled={busy} className={appButton('ghost')} onClick={() => setConfirming(finished ? 'delete' : 'cancel')}>{finished ? 'Delete task' : 'Cancel task'}</button>
          )}
        </div>
        {confirming ? (
          <div role="group" aria-label="Confirm" className="flex flex-wrap items-center gap-2 text-sm text-ev-ink">
            <span>{confirming === 'delete' ? 'Delete this task and its history for good?' : 'Cancel this task? An agent working on it is told at its next update.'}</span>
            <button type="button" disabled={busy} className={appButton('danger')} onClick={() => void act(confirming, confirming === 'cancel' ? message : undefined)}>{confirming === 'delete' ? 'Delete for good' : 'Yes, cancel it'}</button>
            <button type="button" className={appButton('ghost')} onClick={() => setConfirming(null)}>Keep it</button>
          </div>
        ) : null}
      </form>
    </>
  );
}

/** Where the work stands, as the next agent to pick it up is told. */
function Standing({ task }: { task: TaskDetail }) {
  const plan = task.next_steps;
  const source = (fact: { by: string; at: string }) => <span className="text-xs font-normal text-ev-ink-2">{fact.by} · {when(fact.at)}</span>;
  const lists = [
    // A plan is written in one go, so who wrote it is said once.
    { title: 'Next steps', source: plan && source(plan), items: plan?.steps.map((text, i) => ({ id: String(i), text, source: null })) ?? [] },
    { title: 'Decisions', source: null, items: task.decisions?.map((fact) => ({ id: fact.id, text: fact.text, source: source(fact) })) ?? [] },
    { title: 'Limits', source: null, items: task.constraints?.map((fact) => ({ id: fact.id, text: fact.text, source: source(fact) })) ?? [] },
  ].filter((list) => list.items.length);
  return lists.map((list) => (
    <section key={list.title} className="grid gap-2">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h2 className="font-round text-[15px] font-bold text-ev-ink">{list.title}</h2>
        {list.source}
      </div>
      <ul aria-label={list.title} className="grid list-disc gap-2 pl-5 text-sm text-ev-ink">
        {list.items.map((item) => <li key={item.id} className="break-words">{item.text} {item.source}</li>)}
      </ul>
    </section>
  ));
}

function LinkedItem({ item }: { item: { id: string; title: string | null; kind: string | null } }) {
  if (item.title === null) return <span className="text-xs text-ev-ink-2">A deleted item</span>;
  const className = cn(appButton('secondary', 'sm'), 'max-w-full');
  const label = <span className="truncate">{item.title}</span>;
  if (item.kind === 'dictation') return <Link href="/app/dictation" className={className}>{label}</Link>;
  return <Link href={`/app/${item.kind === 'meeting' ? 'meetings' : 'captures'}/${encodeURIComponent(item.id)}`} className={className}>{label}</Link>;
}
