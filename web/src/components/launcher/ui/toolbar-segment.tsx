import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Kbd } from './kbd';

export type ToolbarSegmentProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  icon: LucideIcon;
  label: string;
  /** Optional kind tone for the icon badge (voice, meeting, screen). */
  tone?: 'voice' | 'meeting' | 'screen';
  /** Tooltip, e.g. "Records both sides of a call". */
  hint?: string;
  kbd?: string;
};

/**
 * One of the four capture buttons (DESIGN.md §5): a raised tile, icon over label.
 * While a capture runs the whole shelf becomes the live bar, so a segment never
 * shows Stop itself.
 */
export const ToolbarSegment = forwardRef<HTMLButtonElement, ToolbarSegmentProps>(function ToolbarSegment(
  { icon: Icon, label, tone, hint, kbd, className, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      title={hint}
      aria-label={hint ? `${label}: ${hint}` : label}
      className={cn('ev-seg', className)}
      {...rest}
    >
      <span className="ev-seg-icon" data-tone={tone} aria-hidden>
        <Icon size={15} strokeWidth={1.85} />
      </span>
      <span className="ev-seg-label">{label}</span>
      {kbd && <Kbd keys={kbd} className="ev-seg-kbd" />}
    </button>
  );
});

export function ToolbarShelf({ className, children, label = 'Capture' }: { className?: string; children: ReactNode; label?: string }) {
  return (
    <div role="toolbar" aria-label={label} className={cn('ev-shelf', className)}>
      {children}
    </div>
  );
}
