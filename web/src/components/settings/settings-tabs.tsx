import { Link, useLocation } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef } from 'react';
import { AppPage, AppPageHeader } from '@/components/ui/app-page';

const TABS = [
  { to: '/app/settings', label: 'General' },
  { to: '/app/settings', hash: 'transcription', label: 'Transcription' },
  { to: '/app/settings', hash: 'notes', label: 'Notes and email' },
  { to: '/app/integrations', label: 'Integrations' },
  { to: '/app/notetaker', label: 'Notetaker' },
  { to: '/app/settings', hash: 'data', label: 'Your data' },
] as const;

/** The pages the sidebar's Settings stands for. */
export const SETTINGS_PAGES: readonly string[] = [...TABS.map(({ to }) => to), '/app/browser'];

/** One page under Settings, beside the list of them all: a column on a wide screen, a row that scrolls on a phone. */
export function SettingsLayout({ children }: { children: ReactNode }) {
  const at = useLocation({ select: (location) => location.pathname + (location.hash && `#${location.hash}`) });
  const row = useRef<HTMLElement>(null);
  // Where the row scrolls, the open one is brought into it.
  useEffect(() => {
    const open = [...(row.current?.children ?? [])].find((one) => one.getAttribute('href') === at) as HTMLElement | undefined;
    if (row.current && open) row.current.scrollLeft = open.offsetLeft - (row.current.clientWidth - open.offsetWidth) / 2;
  }, [at]);
  return (
    <AppPage>
      <AppPageHeader title="Settings" />
      <div className="flex flex-col gap-6 md:flex-row md:gap-12">
        <nav ref={row} aria-label="Settings" className="relative -mx-2.5 flex shrink-0 gap-px overflow-x-auto md:w-40 md:flex-col md:overflow-visible">
          {TABS.map(({ label, ...place }) => (
            <Link
              key={label}
              {...place}
              activeOptions={{ exact: true, includeHash: true, includeSearch: false }}
              className="flex h-8 shrink-0 items-center rounded-[var(--ev-r-ctl)] px-2.5 text-[13px]"
              activeProps={{ className: 'bg-[var(--ev-press)] font-medium text-ev-ink' }}
              inactiveProps={{ className: 'text-ev-ink-2 hover:bg-[var(--ev-hover)] hover:text-ev-ink' }}
            >
              {label}
            </Link>
          ))}
        </nav>
        <div className="flex min-w-0 max-w-2xl flex-1 flex-col gap-8">{children}</div>
      </div>
    </AppPage>
  );
}
