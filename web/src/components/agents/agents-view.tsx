import { Link as RouterLink } from '@tanstack/react-router';
import { ArrowLeft, CircleHelp, Cloud, FolderOpen, Laptop, Mail, MessagesSquare, Plus, Ticket, Unplug, Users, X } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { useRoom } from '@/components/agent-room';
import { ConnectCommand, useComputers } from '@/components/computers';
import { KeepPlace } from '@/components/shell/keep-place';
import { AppAlert, AppPage, AppPageHeader, appButton } from '@/components/ui/app-page';
import { LogPages } from '@/components/vault/log-pages';
import { agentKey, agentName, type AgentPlace, agentPlaces, placeMissing } from '@/lib/agent-places';
import { ago } from '@/lib/ago';
import { type OverviewTicket, ticketOverview } from '@/lib/api/use-ticket-overview';
import { cn } from '@/lib/utils';
import type { RoomAgent } from '@/server/agent-room';
import type { Computer } from '@/server/computers';
import { AgentFace, AtWork } from './agent-face';
import { Conversation } from './conversation';

/** Agents that stopped are folded after this many on one computer. Those at work never are. */
const FEW = 3;
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Every computer and the agents on it, what each is doing, and beside them what they tell each other. */
export function AgentsView({ visit }: { visit: string | null }) {
  const { room, failed, refresh } = useRoom();
  const { computers, failed: computersFailed, error, disconnect } = useComputers();
  const { data: tickets, refresh: refreshTickets } = ticketOverview.use();
  const [chosen, setChosen] = useState<string | null>(null);
  const [everyone, setEveryone] = useState(false);
  const [adding, setAdding] = useState(false);
  // What waits for the person is asked for along with the agents.
  useEffect(() => { refreshTickets(); }, [room, refreshTickets]);
  useEffect(() => {
    if (!chosen) return;
    const close = (event: KeyboardEvent) => {
      // What is half written would go with it.
      if (event.key === 'Escape' && !(event.target instanceof HTMLTextAreaElement && event.target.value)) setChosen(null);
    };
    addEventListener('keydown', close);
    return () => removeEventListener('keydown', close);
  }, [chosen]);

  const loaded = (room !== null || failed) && (computers !== null || computersFailed);
  const agent = room?.agents.find((one) => agentKey(one) === chosen) ?? null;
  const places = agentPlaces(room?.agents ?? [], computers ?? []);
  const working = room?.agents.filter((one) => one.active).length ?? 0;
  const connected = computers?.filter((one) => one.connected).length ?? 0;
  const questions = tickets?.needs_you ?? [];
  const nothing = loaded && !places.length;

  // Beside the list where there is room. On a phone, in its place.
  const reading = agent !== null || everyone;

  return (
    <AppPage>
      <KeepPlace key={visit} visit={visit} ready={loaded} />
      <div className={cn('grid items-start gap-6', room && 'lg:grid-cols-[minmax(0,1fr)_minmax(0,25rem)]')}>
        <div className={cn('flex min-w-0 flex-col gap-5', reading && 'max-lg:hidden')}>
          <AppPageHeader
            title="Agents"
            description={room && computers && !nothing ? [working ? `${working} at work` : 'None at work right now', `${count(connected, 'computer')} connected`].join(' · ') : undefined}
            action={
              <div className="flex gap-2">
                {room ? <button type="button" className={cn(appButton('secondary'), 'lg:hidden')} onClick={() => setEveryone(true)}><MessagesSquare className="h-4 w-4" /> Messages</button> : null}
                {!loaded || nothing || adding ? null : <button type="button" className={appButton('secondary')} onClick={() => setAdding(true)}><Plus className="h-4 w-4" /> Connect a computer</button>}
              </div>
            }
          />
          {failed ? <AppAlert>Could not load your agents. Trying again.</AppAlert> : null}
          {computersFailed ? <AppAlert>Could not load your computers. Trying again.</AppAlert> : null}
          {error ? <AppAlert>{error}</AppAlert> : null}
          {adding && !nothing ? (
            <section aria-label="Connect a computer" className="flex items-start justify-between gap-3 rounded-[var(--ev-r-panel)] border border-ev-line-strong bg-ev-raised p-4">
              <ConnectCommand />
              <button type="button" aria-label="Close" className={cn(appButton('ghost', 'sm'), 'px-1.5')} onClick={() => setAdding(false)}><X className="h-4 w-4" /></button>
            </section>
          ) : null}
          {questions.length ? <Questions tickets={questions} /> : null}
          {!loaded ? <p role="status" className="text-sm text-ev-ink-2">Loading…</p> : nothing ? <FirstAgent /> : places.map((place) => (
            <Place key={place.key} place={place} chosen={chosen} onChoose={(key) => setChosen(key === chosen ? null : key)} onDisconnect={(computer) => void disconnect(computer)} />
          ))}
        </div>
        {room ? (
          // As tall as the window leaves under the app's top bar, so the place to write is always in view.
          <aside aria-label={agent ? agent.agent : 'Every agent'} className={cn('flex h-[calc(100dvh-6rem)] min-w-0 flex-col overflow-hidden rounded-[var(--ev-r-panel)] border border-ev-line-strong bg-ev-raised lg:sticky lg:top-8 lg:h-[calc(100dvh-7rem)] lg:min-h-80', !reading && 'max-lg:hidden')}>
            <Panel key={`${chosen ?? ''}/${everyone}`} agent={agent} onClose={() => { setChosen(null); setEveryone(false); }}>
              <Conversation room={room} refresh={refresh} agent={agent} fill />
            </Panel>
          </aside>
        ) : null}
      </div>
    </AppPage>
  );
}

function Questions({ tickets }: { tickets: OverviewTicket[] }) {
  return (
    <section aria-label="Waiting for you" className="overflow-hidden rounded-[var(--ev-r-panel)] bg-ev-warn-soft">
      <ul>
        {tickets.map((ticket) => (
          <li key={ticket.id}>
            <RouterLink to="/app/agents" hash={ticket.id} className="flex items-center gap-3 px-4 py-3 text-sm hover:bg-[var(--ev-hover)]">
              <CircleHelp aria-hidden className="h-5 w-5 shrink-0 text-ev-warn-ink" />
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-ev-ink">{ticket.title}</span>
                <span className="block truncate text-[13px] text-ev-ink-2">{ago(ticket.updated_at)} · {ticket.created_by} is waiting for you</span>
              </span>
              <span className={cn(appButton('secondary', 'sm'), 'bg-ev-raised')}>{ticket.kind === 'question' ? 'Answer' : 'Open'}</span>
            </RouterLink>
          </li>
        ))}
      </ul>
    </section>
  );
}

function FirstAgent() {
  const steps: { title: string; body: ReactNode }[] = [
    { title: 'Connect a computer', body: <ConnectCommand /> },
    { title: 'Start Claude Code, Codex, Gemini CLI or Cursor there', body: <p className="text-sm text-ev-ink-2">It checks in when it starts work, and shows up here with what it is doing.</p> },
    { title: 'Do the same on your other computers', body: <p className="text-sm text-ev-ink-2">Your agents then see each other, pass on what they learn and share tickets.</p> },
  ];
  return (
    <section aria-label="Connect your first agent" className="rounded-[var(--ev-r-panel)] border border-ev-line-strong bg-ev-raised p-5">
      <ol className="flex flex-col gap-6">
        {steps.map((step, i) => (
          <li key={step.title} className="flex gap-3">
            <span aria-hidden className={cn('grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-semibold', i ? 'bg-ev-well text-ev-ink-2' : 'bg-ev-brand text-ev-on-brand')}>{i + 1}</span>
            <div className="grid min-w-0 gap-1.5">
              <h2 className="text-sm font-semibold leading-6 text-ev-ink">{step.title}</h2>
              {step.body}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Place({ place, chosen, onChoose, onDisconnect }: { place: AgentPlace; chosen: string | null; onChoose: (key: string) => void; onDisconnect: (computer: Computer) => void }) {
  const [all, setAll] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const { computer, agents } = place;
  const Icon = place.kind === 'cloud' ? Cloud : place.kind === 'teammate' ? Users : Laptop;
  const missing = placeMissing(place);
  const shown = all ? agents : agents.filter((agent, i) => agent.active || i < FEW || agentKey(agent) === chosen);
  const here = computer?.agents.filter((one) => one.connected) ?? [];
  const names = here.map((one) => one.agent).join(' and ');
  const silent = missing || agents.length || !names ? null : here.length > 1 ? `${names} have not checked in this week. They do when they start work.` : `${names} has not checked in this week. It does when it starts work.`;
  return (
    <section aria-label={place.name} className="group/place overflow-hidden rounded-[var(--ev-r-panel)] border border-ev-line-strong bg-ev-raised">
      <header className="flex min-h-11 items-center gap-2.5 px-4 py-2">
        <Icon aria-hidden className="h-4 w-4 shrink-0 text-ev-ink-2" />
        <h2 className="min-w-0 truncate text-[13px] font-semibold text-ev-ink">{place.name}</h2>
        {missing ? <span className="inline-flex items-center gap-1 text-[13px] text-ev-warn-ink"><Unplug aria-hidden className="h-3.5 w-3.5" /> Not connected</span> : null}
        <span className="flex-1" />
        {missing ? <button type="button" aria-expanded={reconnecting} className={appButton('secondary', 'sm')} onClick={() => setReconnecting(!reconnecting)}>{computer?.agents.length ? 'Reconnect' : 'Connect'}</button> : null}
        {computer?.connected && computer.id ? (
          <>
            {/* Rarely wanted, so a mouse finds it on the computer. Touch and the keyboard always have it. */}
            <button type="button" aria-label={`Disconnect ${computer.name}`} className={cn(appButton('ghost', 'sm'), '[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:focus-visible:opacity-100 [@media(hover:hover)]:group-hover/place:opacity-100')} onClick={() => onDisconnect(computer)}>Disconnect</button>
            <span className="text-[13px] text-ev-ink-2">Connected</span>
          </>
        ) : null}
      </header>
      {reconnecting && missing ? <div className="border-t border-ev-line px-4 py-3"><ConnectCommand /></div> : null}
      {shown.length ? (
        <ul aria-label={`Agents on ${place.name}`} className="divide-y divide-ev-line border-t border-ev-line">
          {shown.map((agent) => <AgentRow key={agentKey(agent)} agent={agent} on={agentKey(agent) === chosen} onChoose={() => onChoose(agentKey(agent))} />)}
        </ul>
      ) : null}
      {silent ? <p className="border-t border-ev-line px-4 py-3 text-[13px] text-ev-ink-2">{silent}</p> : null}
      {agents.length > shown.length || all ? (
        <button type="button" className="w-full border-t border-ev-line px-4 py-2 text-left text-[13px] text-ev-ink-2 hover:bg-[var(--ev-hover)] hover:text-ev-ink" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show ${agents.length - shown.length} more from this week`}
        </button>
      ) : null}
    </section>
  );
}

function AgentRow({ agent, on, onChoose }: { agent: RoomAgent; on: boolean; onChoose: () => void }) {
  const { name, app } = agentName(agent);
  const place = agent.project ?? agent.workspace;
  return (
    <li>
      <button type="button" aria-pressed={on} title={agent.agent} onClick={onChoose} className={cn('flex w-full gap-3 px-4 py-3 text-left hover:bg-[var(--ev-hover)]', on && 'bg-ev-coat-soft')}>
        <AgentFace names={[agent.agent, agent.connection]} active={agent.active} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-baseline gap-2 text-[13px]">
            <span className="min-w-0 truncate font-semibold text-ev-ink">{name}</span>
            {app ? <span className="shrink-0 text-ev-ink-3">{app}</span> : null}
            <span className="flex-1" />
            {agent.active ? <AtWork className="shrink-0" /> : <span className="shrink-0 tabular-nums text-ev-ink-3"><span className="sr-only">Last seen </span>{ago(agent.last_seen)}</span>}
          </span>
          <span className={cn('line-clamp-2 break-words text-sm', agent.active ? 'text-ev-ink' : 'text-ev-ink-2')}>{agent.doing ?? 'Has not said what it is doing.'}</span>
          {place || agent.tasks.length || agent.unread ? (
            <span className="flex flex-wrap gap-x-3 gap-y-1 pt-1 text-xs text-ev-ink-2">
              {place ? <Fact icon={FolderOpen}>{place}</Fact> : null}
              {agent.tasks.map((task) => <Fact key={task.id} icon={Ticket}>{task.title}</Fact>)}
              {agent.unread ? <Fact icon={Mail}>{agent.unread} unread</Fact> : null}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

function Fact({ icon: Icon, children }: { icon: typeof Mail; children: ReactNode }) {
  return <span className="inline-flex min-w-0 max-w-full items-center gap-1"><Icon aria-hidden className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{children}</span></span>;
}

/** One agent's messages and what it did, or everyone's. */
function Panel({ agent, onClose, children }: { agent: RoomAgent | null; onClose: () => void; children: ReactNode }) {
  const [view, setView] = useState<'messages' | 'activity'>('messages');
  const tab = (key: typeof view, label: string) => (
    <button type="button" aria-pressed={view === key} onClick={() => setView(key)} className={cn('-mb-px border-b-2 pb-2 text-[13px]', view === key ? 'border-ev-ink font-medium text-ev-ink' : 'border-transparent text-ev-ink-2 hover:text-ev-ink')}>{label}</button>
  );
  const named = agent ? agentName(agent) : null;
  return (
    <>
      {agent && named ? (
        <header className="flex items-start gap-3 px-4 pt-3">
          <button type="button" aria-label="Back to agents" className={cn(appButton('ghost', 'sm'), '-ml-1.5 mt-1 px-1.5 lg:hidden')} onClick={onClose}><ArrowLeft className="h-4 w-4" /></button>
          <AgentFace names={[agent.agent, agent.connection]} active={agent.active} />
          <div className="min-w-0 flex-1 text-[13px]">
            <h2 className="truncate text-sm font-semibold text-ev-ink">{named.name}</h2>
            <p className="truncate text-ev-ink-2">{[named.app, agent.computer, agent.teammate].filter(Boolean).join(' · ') || agent.connection}</p>
            <p>{agent.active ? <AtWork /> : <span className="text-ev-ink-3">Last seen {new Date(agent.last_seen).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>}</p>
            {agent.tasks.map((task) => <RouterLink key={task.id} to="/app/agents" hash={task.id} className="mt-1 flex w-fit max-w-full items-center gap-1.5 text-ev-ink underline decoration-ev-line-strong underline-offset-2 hover:decoration-current"><Ticket aria-hidden className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{task.title}</span></RouterLink>)}
          </div>
          <button type="button" aria-label="Show every agent’s messages" className={cn(appButton('ghost', 'sm'), 'px-1.5 max-lg:hidden')} onClick={onClose}><X className="h-4 w-4" /></button>
        </header>
      ) : null}
      <div role="group" aria-label="Show" className="flex shrink-0 gap-4 border-b border-ev-line px-4 pt-3">
        {agent ? null : <button type="button" aria-label="Back to agents" className="pb-2 text-ev-ink-2 hover:text-ev-ink lg:hidden" onClick={onClose}><ArrowLeft className="h-4 w-4" /></button>}
        {tab('messages', 'Messages')}{tab('activity', 'Activity')}
      </div>
      {view === 'messages' ? children : <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4"><LogPages agent={agent?.agent} /></div>}
    </>
  );
}
