'use client';

import { cn } from '@/lib/utils';

export function Section({
  title,
  icon,
  action,
  children,
  className,
  flush = false,
}: {
  title: string;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  /** The body brings its own spacing. */
  flush?: boolean;
}) {
  return (
    <section
      className={cn(
        'border-t border-ev-line pt-4',
        className,
      )}
    >
      <div className={cn('flex min-h-8 flex-wrap items-center justify-between gap-2', flush ? 'pb-1' : 'mb-2')}>
        <h2 className="flex items-center gap-2 text-sm font-medium text-ev-ink">
          {icon}
          {title}
        </h2>
        {action}
      </div>
      <div>{children}</div>
    </section>
  );
}

export function SubHeading({ children }: { children: React.ReactNode }) {
  return <h3 className="mb-1.5 text-[13px] font-medium text-ev-ink-2">{children}</h3>;
}

export function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center text-sm text-ev-ink-2">
      {children}
    </div>
  );
}
