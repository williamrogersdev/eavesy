import { Link as RouterLink } from '@tanstack/react-router';
import { CircleAlert, CircleCheck, CircleDashed, CircleDot, CircleHelp, CircleSlash, CirclePause, type LucideIcon } from 'lucide-react';
import type { OverviewTicket } from '@/lib/api/use-ticket-overview';
import { ago } from '@/lib/ago';
import { cn } from '@/lib/utils';
import type { TaskSummary } from '@/server/agent-tasks';

/** Agents address the person as "user". */
const forYou = (ticket: TaskSummary) => ticket.for_agent?.toLowerCase() === 'user';

/** One state in words, with who has it: the icon and colour only repeat it. */
export function ticketState(ticket: TaskSummary): { text: string; icon: LucideIcon; tone: string } {
  if (ticket.replaced_by) return { text: 'Replaced', icon: CircleSlash, tone: 'text-ev-ink-3' };
  if (ticket.kind === 'decision') return { text: 'Decided', icon: CircleCheck, tone: 'text-ev-leaf' };
  if (ticket.kind === 'question' && ticket.status === 'done') return { text: 'Answered', icon: CircleCheck, tone: 'text-ev-leaf' };
  if (ticket.status === 'done') return { text: 'Done', icon: CircleCheck, tone: 'text-ev-leaf' };
  if (ticket.status === 'cancelled') return { text: 'Cancelled', icon: CircleSlash, tone: 'text-ev-ink-3' };
  if (forYou(ticket)) return { text: 'Waiting for you', icon: CircleHelp, tone: 'text-ev-warn-ink' };
  if (ticket.status === 'blocked') return { text: ticket.holder ? `${ticket.holder} is blocked` : 'Blocked', icon: CircleAlert, tone: 'text-ev-warn-ink' };
  if (ticket.holder && ticket.claimable) return { text: `${ticket.holder} went quiet`, icon: CirclePause, tone: 'text-ev-ink-3' };
  if (ticket.status === 'working') return { text: `${ticket.holder ?? 'An agent'} is working`, icon: CircleDot, tone: 'text-ev-coat' };
  return { text: ticket.for_agent ? `For ${ticket.for_agent}` : 'Open', icon: CircleDashed, tone: 'text-ev-ink-3' };
}

export function Status({ task }: { task: TaskSummary }) {
  const { text, icon: Icon, tone } = ticketState(task);
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 font-medium text-ev-ink">
      <Icon className={cn('h-4 w-4 shrink-0', tone)} strokeWidth={2} aria-hidden />
      <span className="truncate">{text}</span>
    </span>
  );
}

/** Tickets one to a line; a blocked one also says what it is stuck on. */
export function TicketList({ tickets, label, hideProject }: { tickets: OverviewTicket[]; label: string; hideProject?: boolean }) {
  return (
    <ul aria-label={label} className="flex flex-col">
      {tickets.map((ticket) => {
        const { text, icon: Icon, tone } = ticketState(ticket);
        const who = ticket.holder ?? (forYou(ticket) ? `From ${ticket.created_by}` : ticket.status === 'open' && ticket.for_agent ? `For ${ticket.for_agent}` : null);
        return (
          <li key={ticket.id} className="border-b border-ev-line last:border-b-0">
            <RouterLink to="/app/agents" hash={ticket.id} className="-mx-2 flex items-start gap-2.5 rounded-[var(--ev-r-ctl)] px-2 py-2 hover:bg-[var(--ev-hover)]">
              <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', tone)} strokeWidth={2} aria-label={text} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-ev-ink">{ticket.title}</span>
                {ticket.waiting_on ? <span className="line-clamp-2 text-[13px] text-ev-warn-ink">{ticket.waiting_on}</span> : null}
                {/* On a phone the columns go under the title. */}
                <span className="block truncate text-[13px] text-ev-ink-2 sm:hidden">{[hideProject ? null : ticket.project, who].filter(Boolean).join(' · ')}</span>
              </span>
              <span className="hidden w-28 shrink-0 truncate text-[13px] leading-5 text-ev-ink-2 sm:block">{who}</span>
              {hideProject ? null : <span className="hidden w-28 shrink-0 truncate text-[13px] leading-5 text-ev-ink-2 sm:block">{ticket.project}</span>}
              <time dateTime={ticket.updated_at} title={new Date(ticket.updated_at).toLocaleString()} className="w-12 shrink-0 text-right text-[13px] tabular-nums leading-5 text-ev-ink-3">{ago(ticket.updated_at)}</time>
            </RouterLink>
          </li>
        );
      })}
    </ul>
  );
}
