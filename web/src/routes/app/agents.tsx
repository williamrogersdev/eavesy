import { createFileRoute, Link as RouterLink, useLocation, useNavigate, useRouter } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AgentRoom } from '@/components/agent-room';
import { api, area, Field, RequestError, when } from '@/components/agent-tasks';
import { Computers } from '@/components/computers';
import { NoteMarkdown } from '@/components/notes/note-markdown';
import { Status, TicketList } from '@/components/tickets/ticket-list';
import { Link } from '@/components/ui/app-link';
import { KeepPlace } from '@/components/shell/keep-place';
import { AppAlert, AppPage, AppPageHeader, appButton } from '@/components/ui/app-page';
import { visitKey } from '@/lib/scroll-places';
import { cn } from '@/lib/utils';
import type { TaskDetail, TaskEntry } from '@/server/agent-tasks';

export const Route = createFileRoute('/app/agents')({ component: AgentsPage });

const REFRESH_MS = 5_000;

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
  answered: 'answered',
};

function AgentsPage() {
  // What is open, and by which visit: null until mounted, since the server knows neither.
  const [{ selected, visit }, setShown] = useState<{ selected: string; visit: string | null }>({ selected: '', visit: null });
  const [roomLoaded, setRoomLoaded] = useState(false);
  const [computersLoaded, setComputersLoaded] = useState(false);

  // The open ticket is in the address, so a link an agent gives opens it and Back closes it. It is asked of
  // the router, since following a link inside the app fires no hashchange, and only once mounted, since
  // the server never sees a hash.
  const navigate = useNavigate();
  // While another page loads, the address is already that page's: this one stays as it is until then. It
  // also stays for a place in the page, which is no ticket.
  const isView = ({ pathname, hash: to }: { pathname: string; hash: string }) => /^\/app\/agents\/?$/.test(pathname) && (!to || to.startsWith('tsk_'));
  const hash = useLocation({ select: (location) => (isView(location) ? location.hash : null) });
  const key = useLocation({ select: (location) => (isView(location) ? visitKey(location) : null) });
  useEffect(() => {
    if (hash !== null) setShown({ selected: hash, visit: key });
  }, [hash, key]);

  if (selected) {
    return (
      <AppPage width="reading">
        <TaskView key={selected} id={selected} visit={visit} onDeleted={() => void navigate({ to: '/app', replace: true })} />
      </AppPage>
    );
  }
  return (
    <AppPage width="reading" className="gap-8">
      <KeepPlace key={visit} visit={visit} ready={roomLoaded && computersLoaded} />
      <AppPageHeader title="Agents" />
      <AgentRoom onLoaded={setRoomLoaded} />
      <Computers onLoaded={setComputersLoaded} />
    </AppPage>
  );
}

function TaskView({ id, visit, onDeleted }: { id: string; visit: string | null; onDeleted: () => void }) {
  const router = useRouter();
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
      setError(cause instanceof RequestError ? cause.message : 'Could not load this ticket. Trying again.');
      return;
    }
    setError('');
  }, [url]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => document.visibilityState === 'visible' && void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  async function act(action: 'note' | 'release' | 'cancel' | 'reopen' | 'delete' | 'answer', text?: string) {
    setBusy(true);
    try {
      await api('/api/agent-tasks', { action, id, ...(text ? { text } : {}), ...(action === 'release' && task?.holder ? { holder: task.holder } : {}) });
      if (action === 'delete') return onDeleted();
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

  // To wherever the ticket was opened from, as it was left; Home for one opened straight from its link.
  const back = (
    <Link href="/app" onClick={(event) => { if (!router.history.canGoBack()) return; event.preventDefault(); router.history.back(); }} className="inline-flex w-fit items-center gap-1 text-[13px] text-ev-ink-2 hover:text-ev-ink"><ArrowLeft className="h-3.5 w-3.5" /> Back</Link>
  );
  const place = <KeepPlace key={visit} visit={visit} ready={task !== null} />;
  if (!task) return <>{place}{back}{error ? <AppAlert>{error}</AppAlert> : <p role="status" className="text-sm text-ev-ink-2">Loading…</p>}</>;

  const finished = task.status === 'done' || task.status === 'cancelled';
  // The newest page moves on as entries arrive, so what it shares with the older pages is shown once.
  const bySeq = new Map([...(older?.log ?? []), ...task.log].map((entry) => [entry.seq, entry]));
  const log = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const before = older ? older.before : task.earlier_before;
  const message = comment.trim();
  const asks = task.kind === 'question' && !finished;
  return (
    <>
      {place}
      {back}
      <header className="flex flex-col items-start gap-2">
        <h1 className="max-w-full break-words text-xl font-semibold leading-7 tracking-tight text-ev-ink">{task.title}</h1>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ev-ink-2">
          <Status task={task} />
          {task.project ? <span>{task.project}</span> : null}
          <span>{task.created_by}, {when(task.created_at)}</span>
          {task.workspace ? <span>{task.workspace}</span> : null}
          {task.parent_id ? <RouterLink to="/app/agents" hash={task.parent_id} className="underline underline-offset-2">Part of a larger ticket</RouterLink> : null}
          {task.link ? (task.link.url ? <a href={task.link.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">{task.link.key} in {task.link.system}</a> : <span>{task.link.key} in {task.link.system}</span>) : null}
        </p>
      </header>
      {error ? <AppAlert>{error}</AppAlert> : null}
      <section aria-label="Details" className="text-sm text-ev-ink"><NoteMarkdown text={task.brief} /></section>
      {task.said ? (
        <figure className="grid gap-1 text-sm">
          <blockquote className="whitespace-pre-wrap break-words border-l-2 border-ev-line-strong pl-4 text-ev-ink">{task.said.words}</blockquote>
          <figcaption className="pl-4 text-[13px] text-ev-ink-2">
            {task.said.by} · {when(task.said.at)}{task.said.recorded_by ? ` · Written down by ${task.said.recorded_by}` : ''}
            {task.replaced_by ? <> · <RouterLink to="/app/agents" hash={task.replaced_by} className="underline">Replaced</RouterLink></> : null}
          </figcaption>
        </figure>
      ) : null}
      <Standing task={task} />
      {task.subtasks.length ? (
        <section className="grid gap-2">
          <h2 className="text-sm font-semibold text-ev-ink">Parts</h2>
          <TicketList tickets={task.subtasks} label="Parts" hideProject />
        </section>
      ) : null}
      <section className="grid gap-3">
        <h2 className="text-sm font-semibold text-ev-ink">History</h2>
        {before ? <button type="button" className={cn(appButton('secondary', 'sm'), 'justify-self-start')} onClick={() => void loadOlder(before)}>Show earlier</button> : null}
        <ol className="grid gap-4 border-l border-ev-line pl-4">
          {log.map((entry) => (
            <li key={entry.seq} className="grid gap-1 text-sm">
              <p className="text-ev-ink-2">
                <strong className="font-medium text-ev-ink">{entry.agent}</strong>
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
      <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (message) void act(asks ? 'answer' : 'note', message); }}>
        <Field label={asks ? 'Your answer' : 'Comment'}><textarea value={comment} onChange={(event) => setComment(event.target.value)} maxLength={asks ? 4_000 : 8_000} className={area} /></Field>
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy || !message} className={appButton('primary')}>{asks ? 'Answer' : 'Comment'}</button>
          {asks ? <button type="button" disabled={busy || !message} className={appButton('secondary')} onClick={() => void act('note', message)}>Comment</button> : null}
          {task.holder ? <button type="button" disabled={busy} className={appButton('secondary')} onClick={() => void act('release', message)}>Release from {task.holder}</button> : null}
          {finished && task.kind !== 'decision' ? <button type="button" disabled={busy} className={appButton('secondary')} onClick={() => void act('reopen', message)}>Reopen</button> : null}
          {confirming || (finished && 'created_by_teammate' in task) ? null : (
            <button type="button" disabled={busy} className={appButton('ghost')} onClick={() => setConfirming(finished ? 'delete' : 'cancel')}>{finished ? 'Delete ticket' : 'Cancel ticket'}</button>
          )}
        </div>
        {confirming ? (
          <div role="group" aria-label="Confirm" className="flex flex-wrap items-center gap-2 text-sm text-ev-ink">
            <span>{confirming === 'delete' ? 'Delete this ticket and its history for good?' : 'Cancel this ticket?'}</span>
            <button type="button" disabled={busy} className={appButton('danger')} onClick={() => void act(confirming, confirming === 'cancel' ? message : undefined)}>{confirming === 'delete' ? 'Delete for good' : 'Cancel ticket'}</button>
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
        <h2 className="text-sm font-semibold text-ev-ink">{list.title}</h2>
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
