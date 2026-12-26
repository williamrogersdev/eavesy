import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

/**
 * A row in a Card that opens to show more: its name, one line of help, and what's
 * inside in a word or two ("3 notes"). For lists and options most people never
 * need, so a page shows its main settings first.
 */
export function Fold({ label, hint, value, defaultOpen = false, children }: {
  label: ReactNode;
  hint?: ReactNode;
  value?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details className="ev-fold" open={open} onToggle={(event) => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
      <summary>
        <span className="min-w-0 flex-1">
          <span className="ev-set-label block">{label}</span>
          {hint && <span className="ev-set-hint block">{hint}</span>}
        </span>
        {value && <span className="ev-fold-value">{value}</span>}
        <ChevronRight size={15} strokeWidth={1.9} aria-hidden />
      </summary>
      <div className="ev-fold-body">{children}</div>
    </details>
  );
}
