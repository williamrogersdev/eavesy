import { Plus, Ticket as TicketIcon } from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { Link } from '@/components/ui/app-link';
import { appButton, appInput } from '@/components/ui/app-page';
import { type Ticket, useTicketPick } from '@/lib/api/tickets';
import { cn } from '@/lib/utils';

/** Puts the item on this page on a ticket, for the agents working on it. */
export function AddToTicket({ itemId, title, projectId }: { itemId: string; title: string; projectId?: string | null }) {
  const [open, setOpen] = useState(false);
  const [added, setAdded] = useState<Ticket | null>(null);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return (
    <span ref={root} className="relative inline-flex items-center gap-2">
      <button type="button" aria-expanded={open} className={appButton('secondary', 'sm')} onClick={() => { setAdded(null); setOpen(!open); }}>
        <TicketIcon className="h-3.5 w-3.5" aria-hidden />
        Add to ticket
      </button>
      {added ? <span role="status" className="text-xs text-ev-ink-2">Added to <Link href={`/app/agents#${added.id}`} className="text-ev-ink underline underline-offset-2">{added.title}</Link></span> : null}
      {open ? <Picker itemId={itemId} title={title} projectId={projectId} onClose={() => setOpen(false)} onAdded={(ticket) => { setAdded(ticket); setOpen(false); }} /> : null}
    </span>
  );
}

function Picker({ itemId, title, projectId, onClose, onAdded }: { itemId: string; title: string; projectId?: string | null; onClose: () => void; onAdded: (ticket: Ticket) => void }) {
  const { loading, typed, setTyped, choices, busy, error, pick } = useTicketPick({ id: () => Promise.resolve(itemId), title, project: projectId }, onAdded);
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
    if (event.key === 'Enter' && typed.trim() && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement) { event.preventDefault(); void pick(choices[0]); }
  };
  return (
    <div role="dialog" aria-label="Add to ticket" onKeyDown={keys} className="absolute left-0 top-full z-20 mt-1.5 grid w-72 grid-cols-[minmax(0,1fr)] gap-1 rounded-[var(--ev-r-panel)] bg-ev-raised p-2 shadow-[0_0_0_0.5px_var(--ev-line-strong),0_12px_32px_rgb(0_0_0/0.18)] sm:left-auto sm:right-0">
      <input autoFocus value={typed} onChange={(event) => setTyped(event.target.value)} aria-label="Find or name a ticket" placeholder="Find or name a ticket" className={appInput} />
      {error ? <p role="alert" className="px-2 py-1 text-xs text-ev-warn-ink">{error}</p> : null}
      {loading ? null : (
        <ul>
          {choices.map((choice) => (
            <li key={choice.kind === 'open' ? choice.ticket.id : 'new'}>
              <button type="button" disabled={busy} onClick={() => void pick(choice)} className={cn('flex min-h-9 w-full items-center gap-2 rounded-[var(--ev-r-ctl)] px-2 text-left text-sm text-ev-ink hover:bg-[var(--ev-hover)]', busy && 'opacity-50')}>
                {choice.kind === 'new' ? <><Plus className="h-3.5 w-3.5 shrink-0" aria-hidden /><span className="truncate">New ticket “{choice.title}”</span></> : <><span className="min-w-0 flex-1 truncate">{choice.ticket.title}</span>{choice.ticket.project ? <span className="max-w-[40%] truncate text-xs text-ev-ink-2">{choice.ticket.project}</span> : null}</>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
