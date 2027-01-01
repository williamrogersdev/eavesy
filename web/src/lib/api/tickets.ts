import { useEffect, useMemo, useState } from 'react';
import type { TaskSummary } from '@/server/agent-tasks';
import { accountCall, errMsg, isDesktop } from '@/lib/desktop/bridge';

export type Ticket = Pick<TaskSummary, 'id' | 'title' | 'project'>;
/** An open ticket, or a new one named by what was typed. */
export type TicketChoice = { kind: 'open'; ticket: Ticket } | { kind: 'new'; title: string };

const TITLE_MAX = 160;
const SHOWN = 6;

async function call<T>(method: 'GET' | 'POST', body?: unknown): Promise<T> {
  if (isDesktop()) return accountCall<T>(method, '/api/agent-tasks', body);
  const response = await fetch('/api/agent-tasks', { method, cache: 'no-store', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const result = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  // A code such as invalid_request says nothing to a person.
  if (!response.ok || !result) throw new Error(result?.error?.includes(' ') ? result.error : 'That didn’t work. Try again.');
  return result;
}

/** The open tickets with every typed word in their name, then a new one with that name. */
export function ticketChoices(tickets: Ticket[], typed: string): TicketChoice[] {
  const title = typed.trim().replace(/\s+/g, ' ').slice(0, TITLE_MAX);
  const words = title.toLowerCase().split(' ').filter(Boolean);
  const open = tickets
    .filter((ticket) => words.every((word) => `${ticket.title} ${ticket.project ?? ''}`.toLowerCase().includes(word)))
    .slice(0, SHOWN)
    .map((ticket): TicketChoice => ({ kind: 'open', ticket }));
  return title ? [...open, { kind: 'new', title }] : open;
}

export interface AttachItem {
  /** Its library id. Something still on this Mac is saved first, which is why this is asked for late. */
  id: () => Promise<string>;
  title: string;
  /** The project a new ticket about it belongs to. */
  project?: string | null;
}

/** Choosing the ticket an item goes on: the web app and the Mac's clipboard panel each draw it their own way. */
export function useTicketPick(item: AttachItem, onAdded: (ticket: Ticket) => void) {
  const [tickets, setTickets] = useState<Ticket[] | null>(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Saved once: a second try after a failed attach must not save the item again.
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void call<{ tasks: Ticket[] }>('GET').then(
      (body) => { if (live) setTickets(body.tasks); },
      // Nothing is offered without the list. Opening the picker again asks for it again.
      (cause: unknown) => { if (live) setError(errMsg(cause)); },
    );
    return () => { live = false; };
  }, []);

  const choices = useMemo(() => ticketChoices(tickets ?? [], typed), [tickets, typed]);

  async function pick(choice: TicketChoice) {
    // Until the open tickets are in, Enter would make a new one beside the one that was meant.
    if (busy || tickets === null) return;
    setBusy(true);
    setError(null);
    try {
      const id = saved ?? (await item.id());
      setSaved(id);
      const ticket = choice.kind === 'open'
        ? choice.ticket
        : await call<Ticket>('POST', { action: 'create', title: choice.title, brief: choice.title, project: item.project ?? undefined, refs: [id] });
      if (choice.kind === 'open') await call('POST', { action: 'note', id: ticket.id, text: `Attached “${item.title}”.`, refs: [id] });
      onAdded(ticket);
    } catch (cause) {
      setError(errMsg(cause));
      setBusy(false);
    }
  }

  return { loading: tickets === null, typed, setTyped, choices, busy, error, pick };
}
