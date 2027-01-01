import { useLocation, useNavigate } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { useRoom } from '@/components/agent-room';
import { api, NewTask } from '@/components/agent-tasks';
import { KindIcon } from '@/components/library/kind';
import { KeepPlace } from '@/components/shell/keep-place';
import { TicketList } from '@/components/tickets/ticket-list';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppPage, AppPageHeader, appButton, appHeading } from '@/components/ui/app-page';
import { KeepNotes } from '@/components/vault/keep-notes';
import { LogList } from '@/components/vault/log-list';
import { useVault } from '@/components/vault/use-vault';
import { ago } from '@/lib/ago';
import { useLibraryItems } from '@/lib/api/use-library';
import { type OverviewTicket, ticketOverview } from '@/lib/api/use-ticket-overview';
import { visitKey } from '@/lib/scroll-places';
import { cn } from '@/lib/utils';
import type { TaskSummary } from '@/server/agent-tasks';

const REFRESH_MS = 5_000;
const FEW = 6;

/** What needs someone comes first, then what is moving, then what isn't. */
const GROUPS = [
  { key: 'needs_you', title: 'Waiting for you' },
  { key: 'blocked', title: 'Blocked' },
  { key: 'working', title: 'In progress' },
  { key: 'quiet', title: 'Gone quiet' },
  { key: 'open', title: 'Open' },
  { key: 'closed', title: 'Closed today' },
] as const;

interface View {
  new?: 'ticket';
  show?: 'closed';
  in?: string;
}

/** Where everything stands, across every project. */
export function Home({ creating, closed, project, onChange }: { creating: boolean; closed: boolean; project?: string; onChange: (view: View) => void }) {
  const navigate = useNavigate();
  const { data, error, refresh } = ticketOverview.use();
  // Null until mounted, since the server doesn't know the visit; and while the next page loads, still this one's.
  const [visit, setVisit] = useState<string | null>(null);
  const key = useLocation({ select: (location) => (/^\/app\/?$/.test(location.pathname) ? visitKey(location) : null) });
  useEffect(() => {
    if (key !== null) setVisit(key);
  }, [key]);
  useEffect(() => {
    const timer = setInterval(() => document.visibilityState === 'visible' && refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const places = data?.projects ?? [];
  const chosen = places.find((place) => place.project_id === project);
  const inScope = (tickets: OverviewTicket[]) => (chosen ? tickets.filter((ticket) => ticket.project === chosen.project) : tickets);
  const groups = data ? GROUPS.map((group) => ({ ...group, tickets: inScope(data[group.key]), total: (chosen ? [chosen] : places).reduce((sum, place) => sum + place[group.key], 0) })).filter((group) => group.tickets.length) : [];
  const keep: View = { ...(closed ? { show: 'closed' } : {}), ...(chosen?.project_id ? { in: chosen.project_id } : {}) };

  return (
    <AppPage>
      <KeepPlace key={visit} visit={visit} ready={Boolean(data || error)} />
      <AppPageHeader
        title="Home"
        action={creating ? null : <button type="button" className={appButton('secondary')} onClick={() => onChange({ ...keep, new: 'ticket' })}><Plus className="h-4 w-4" /> New ticket</button>}
      />
      <KeepNotes once />
      {creating ? <NewTask project={chosen?.project_id ?? undefined} onClose={() => onChange(keep)} onCreated={(id) => void navigate({ to: '/app/agents', hash: id })} /> : null}
      <div className="grid items-start gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="flex min-w-0 flex-col gap-8">
          <section aria-label="Tickets" className="flex flex-col gap-6">
            <div className="flex items-end justify-between gap-4 border-b border-ev-line">
              <div role="group" aria-label="Project" className="-mb-px flex min-w-0 flex-1 gap-4 overflow-x-auto">
                <Tab on={!chosen} onClick={() => onChange(closed ? { show: 'closed' } : {})}>All projects</Tab>
                {places.filter((place) => place.project_id && place.project).map((place) => (
                  <Tab key={place.project_id} on={place === chosen} onClick={() => onChange({ ...(closed ? { show: 'closed' } : {}), in: place.project_id ?? undefined })}>{place.project}</Tab>
                ))}
              </div>
              <button type="button" aria-pressed={closed} className="shrink-0 pb-2 text-[13px] text-ev-ink-2 hover:text-ev-ink" onClick={() => onChange({ ...(chosen?.project_id ? { in: chosen.project_id } : {}), ...(closed ? {} : { show: 'closed' }) })}>
                {closed ? 'Show open' : 'Show closed'}
              </button>
            </div>
            {error && !data ? <AppAlert>Could not load your tickets. Trying again.</AppAlert> : null}
            {closed ? <ClosedTickets project={chosen?.project_id ?? undefined} /> : !data ? (
              error ? null : <p role="status" className="text-sm text-ev-ink-2">Loading…</p>
            ) : groups.length ? groups.map((group) => (
              <section key={group.key} aria-label={group.title}>
                <h2 className={cn(appHeading, 'pb-1')}>{group.title} <span className="font-normal tabular-nums text-ev-ink-3">{group.total}</span></h2>
                <TicketList tickets={group.tickets} label={group.title} hideProject={Boolean(chosen)} />
              </section>
            )) : <p className="text-sm text-ev-ink-2">No open tickets.</p>}
          </section>
          <Activity />
        </div>
        <aside className="flex min-w-0 flex-col gap-8">
          <AtWork />
          <Recent />
        </aside>
      </div>
    </AppPage>
  );
}

function Tab({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} className={cn('shrink-0 border-b-2 pb-2 text-[13px]', on ? 'border-ev-ink font-medium text-ev-ink' : 'border-transparent text-ev-ink-2 hover:text-ev-ink')}>
      {children}
    </button>
  );
}

function ClosedTickets({ project }: { project?: string }) {
  const [tickets, setTickets] = useState<TaskSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setTickets(null);
    setFailed(false);
    void api<{ tasks: TaskSummary[] }>(`/api/agent-tasks?status=finished${project ? `&project=${encodeURIComponent(project)}` : ''}`)
      .then((next) => { if (current) setTickets(next.tasks); })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [project]);
  if (failed) return <AppAlert>Could not load closed tickets. Reload to try again.</AppAlert>;
  if (!tickets) return <p role="status" className="text-sm text-ev-ink-2">Loading…</p>;
  return tickets.length ? <TicketList tickets={tickets} label="Closed" hideProject={Boolean(project)} /> : <p className="text-sm text-ev-ink-2">Nothing closed yet.</p>;
}

function Activity() {
  const { data } = useVault(undefined, '');
  if (!data?.log.length) return null;
  return (
    <section aria-label="Activity">
      <Heading href="/app/projects?view=log">Activity</Heading>
      <LogList entries={data.log.slice(0, FEW)} />
    </section>
  );
}

function AtWork() {
  const { room } = useRoom();
  if (!room) return null;
  const active = room.agents.filter((agent) => agent.active);
  return (
    <section aria-label="Agents at work">
      <Heading href="/app/agents">Agents</Heading>
      {active.length ? (
        <ul className="flex flex-col gap-2.5 pt-1">
          {active.slice(0, FEW).map((agent) => (
            <li key={`${agent.teammate ?? ''}/${agent.connection}/${agent.agent}`} className="flex gap-2 text-[13px]">
              <span aria-hidden className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-ev-leaf" />
              <span className="min-w-0">
                <span className="block truncate text-ev-ink">{agent.agent}</span>
                <span className="line-clamp-2 text-ev-ink-2">{[agent.project, agent.doing].filter(Boolean).join(' · ')}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : <p className="text-[13px] text-ev-ink-2">None at work right now.</p>}
    </section>
  );
}

function Recent() {
  const { items } = useLibraryItems();
  if (!items.length) return null;
  return (
    <section aria-label="Recent">
      <Heading href="/app/library">Recent</Heading>
      <ul className="flex flex-col">
        {items.slice(0, FEW).map((item) => (
          <li key={`${item.kind}-${item.id}`}>
            <Link href={item.href} className="-mx-2 flex h-8 items-center gap-2 rounded-[var(--ev-r-ctl)] px-2 text-[13px] text-ev-ink hover:bg-[var(--ev-hover)]">
              <KindIcon item={item} size={14} className="shrink-0 text-ev-ink-3" />
              <span className="min-w-0 flex-1 truncate">{item.title}</span>
              <span className="shrink-0 tabular-nums text-ev-ink-3">{ago(item.createdAt)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Heading({ href, children }: { href: string; children: string }) {
  return (
    <div className="flex items-baseline justify-between pb-1">
      <h2 className={appHeading}>{children}</h2>
      <Link href={href} aria-label={`${children}: see all`} className="text-[13px] text-ev-ink-2 hover:text-ev-ink">See all</Link>
    </div>
  );
}
