import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Every page starts at the same left edge; the narrower ones only limit how far their lines run. */
const WIDTHS = {
  compact: 'max-w-2xl',
  reading: 'max-w-4xl',
  wide: '',
} as const;

export function appButton(
  variant: 'primary' | 'secondary' | 'ghost' | 'danger' = 'secondary',
  size: 'sm' | 'md' = 'md',
) {
  return cn(
    'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[var(--ev-r-ctl)] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50',
    size === 'sm' ? 'h-7 px-2.5 text-[13px]' : 'h-8 px-3 text-[13px]',
    variant === 'primary' && 'bg-ev-brand text-ev-on-brand hover:bg-ev-brand-hover',
    variant === 'secondary' && 'text-ev-ink shadow-[inset_0_0_0_1px_var(--ev-line-strong)] hover:bg-[var(--ev-hover)]',
    variant === 'ghost' && 'text-ev-ink-2 hover:bg-[var(--ev-hover)] hover:text-ev-ink',
    variant === 'danger' && 'bg-ev-warn-soft text-ev-warn-ink hover:bg-[color-mix(in_srgb,var(--ev-warn-soft)_80%,var(--ev-warn-ink))]',
  );
}

/** Rows between hairlines, with no box around them. */
export const appList = 'divide-y divide-ev-line border-y border-ev-line';
export const appHeading = 'text-[13px] font-semibold text-ev-ink';

export function AppPage({
  children,
  className,
  width = 'wide',
}: {
  children: ReactNode;
  className?: string;
  width?: keyof typeof WIDTHS;
}) {
  return (
    <div className="mx-auto w-full max-w-[1120px] px-4 pb-16 pt-6 sm:px-8 sm:pt-8">
      <div className={cn('flex w-full flex-col gap-6', WIDTHS[width], className)}>{children}</div>
    </div>
  );
}

/** `description` is for what the person wrote about the thing on the page, not for explaining the page. */
export function AppPageHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <header className="flex w-full flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h1 className="break-words text-xl font-semibold leading-8 tracking-tight text-ev-ink">{title}</h1>
        {description ? <p className="max-w-2xl text-sm text-ev-ink-2">{description}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </header>
  );
}

/** Says what is missing in a line, with the one thing to do about it. */
export function AppEmptyState({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-1 border-y border-ev-line py-8">
      <h2 className="text-sm font-medium text-ev-ink">{title}</h2>
      {description ? <p className="max-w-md text-sm text-ev-ink-2">{description}</p> : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}

export function AppAlert({
  children,
  tone = 'danger',
}: {
  children: ReactNode;
  tone?: 'danger' | 'info' | 'success';
}) {
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className={cn(
        'rounded-[var(--ev-r-ctl)] px-3 py-2 text-sm',
        tone === 'danger' && 'bg-ev-warn-soft text-ev-warn-ink',
        tone === 'info' && 'bg-ev-well text-ev-ink',
        tone === 'success' && 'bg-ev-leaf-soft text-ev-leaf',
      )}
    >
      {children}
    </div>
  );
}

export function AppSection({
  id,
  title,
  description,
  action,
  children,
  className,
}: {
  id?: string;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section id={id} className={cn('flex scroll-mt-6 flex-col gap-3', className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-ev-ink">{title}</h2>
          {description ? <p className="mt-0.5 text-[13px] text-ev-ink-2">{description}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** One setting: its label, a short hint only where the label can't carry it, and the control on the right. */
export function AppRow({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
}) {
  const Label = htmlFor ? 'label' : 'span';
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 sm:flex-nowrap">
      <div className="min-w-0 max-w-full sm:flex-1">
        <Label {...(htmlFor ? { htmlFor } : {})} className="text-sm text-ev-ink">
          {label}
        </Label>
        {hint ? <p className="text-[13px] text-ev-ink-2">{hint}</p> : null}
      </div>
      <div className="flex min-w-0 max-w-full shrink-0 justify-end">{children}</div>
    </div>
  );
}

export const appInput =
  'h-8 w-full rounded-[var(--ev-r-ctl)] border border-ev-line-strong bg-ev-paper px-2.5 text-sm text-ev-ink outline-none placeholder:text-ev-ink-3 focus:border-ev-coat';
