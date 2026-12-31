import { Link, useLocation } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';

const TABS = [
  { to: '/app/settings', label: 'General' },
  { to: '/app/settings', hash: 'transcription', label: 'Transcription' },
  { to: '/app/settings', hash: 'notes', label: 'Notes and email' },
  { to: '/app/integrations', label: 'Integrations' },
  { to: '/app/notetaker', label: 'Notetaker' },
  { to: '/app/team', label: 'Team' },
  { to: '/app/settings', hash: 'data', label: 'Your data' },
] as const;

/** The pages the sidebar's Settings stands for. */
export const SETTINGS_PAGES: readonly string[] = [...TABS.map(({ to }) => to), '/app/browser'];

const tab = '-mb-px shrink-0 border-b-2 px-3 pb-2.5 pt-1 font-round text-[13.5px] font-bold transition';

/** The way between everything under Settings. */
export function SettingsTabs() {
  const at = useLocation({ select: (location) => location.pathname + (location.hash && `#${location.hash}`) });
  const row = useRef<HTMLElement>(null);
  // On a phone the row scrolls: the open one is brought into it.
  useEffect(() => {
    const open = [...(row.current?.children ?? [])].find((one) => one.getAttribute('href') === at) as HTMLElement | undefined;
    if (row.current && open) row.current.scrollLeft = open.offsetLeft - (row.current.clientWidth - open.offsetWidth) / 2;
  }, [at]);
  return (
    <nav ref={row} aria-label="Settings" className="relative flex gap-1 overflow-x-auto border-b border-ev-line">
      {TABS.map(({ label, ...place }) => (
        <Link
          key={label}
          {...place}
          activeOptions={{ exact: true, includeHash: true, includeSearch: false }}
          className={tab}
          activeProps={{ className: 'border-ev-coat text-ev-coat' }}
          inactiveProps={{ className: 'border-transparent text-ev-ink-2 hover:text-ev-ink' }}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
