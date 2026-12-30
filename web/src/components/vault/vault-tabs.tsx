import { Link } from '@/components/ui/app-link';
import { cn } from '@/lib/utils';

const TABS = [
  { id: 'notes', label: 'Notes', href: '/app/vault' },
  { id: 'log', label: 'Log', href: '/app/vault?view=log' },
  { id: 'memory', label: 'Memory', href: '/app/memory' },
] as const;

/** The parts of the vault. Going from notes to the log stays in the project that is open. */
export function VaultTabs({ current, project }: { current: (typeof TABS)[number]['id']; project?: string }) {
  return (
    <nav aria-label="Vault" className="flex gap-1 border-b border-ev-line">
      {TABS.map((tab) => (
        <Link
          key={tab.id}
          href={project && tab.id !== 'memory' ? `${tab.href}${tab.href.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}` : tab.href}
          aria-current={tab.id === current ? 'page' : undefined}
          className={cn(
            '-mb-px border-b-2 px-3 py-2 font-round text-sm font-bold',
            tab.id === current ? 'border-ev-coat text-ev-ink' : 'border-transparent text-ev-ink-2 hover:text-ev-ink',
          )}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
