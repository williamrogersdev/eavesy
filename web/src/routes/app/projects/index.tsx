import { createFileRoute } from '@tanstack/react-router';
import { ArrowLeft, Search } from 'lucide-react';
import { useState } from 'react';
import { ProjectManager } from '@/components/settings/project-manager';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppPage, AppPageHeader, appInput } from '@/components/ui/app-page';
import { KeepNotes } from '@/components/vault/keep-notes';
import { LogPages } from '@/components/vault/log-pages';
import { NoteRows } from '@/components/vault/note-rows';
import { useVault } from '@/components/vault/use-vault';
import { useProjects } from '@/lib/api/use-projects';
import { cn } from '@/lib/utils';

/** The way into the vault: every project and General, one search over all notes, and what happened last. */
export const Route = createFileRoute('/app/projects/')({
  validateSearch: (search: Record<string, unknown>): { view?: 'log'; new?: 'project' } => (search.view === 'log' ? { view: 'log' } : search.new === 'project' ? { new: 'project' } : {}),
  component: ProjectsPage,
});

function ProjectsPage() {
  return Route.useSearch().view === 'log' ? (
    <AppPage>
      <Link href="/app/projects" className="inline-flex w-fit items-center gap-1 text-xs text-ev-ink-2 hover:text-ev-ink"><ArrowLeft className="h-3.5 w-3.5" /> Projects</Link>
      <AppPageHeader title="Activity" />
      <LogPages />
    </AppPage>
  ) : <Overview />;
}

function Overview() {
  const navigate = Route.useNavigate();
  const { data: projects } = useProjects();
  const [query, setQuery] = useState('');
  const { data, error, move } = useVault(undefined, query);
  const searching = Boolean(query.trim());
  return (
    <AppPage>
      <ProjectManager
        hideList={searching}
        creating={Route.useSearch().new === 'project'}
        onCreating={(creating) => void navigate({ search: creating ? { new: 'project' } : {}, replace: true })}
        search={
          <label className="relative block">
            <span className="sr-only">Search notes in every project</span>
            <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-ev-ink-3" />
            <input type="search" value={query} maxLength={200} onChange={(event) => setQuery(event.target.value)} placeholder="Search notes" className={cn(appInput, 'pl-8')} />
          </label>
        }
      />
      {error ? <AppAlert>{error}</AppAlert> : null}
      {searching && data ? (
        <section aria-label="Notes" className="min-w-0">
          {data.notes.length ? <NoteRows notes={data.notes} projects={projects ?? []} onMove={(id, to) => void move(id, to)} /> : <p className="py-2 text-sm text-ev-ink-2">No notes match.</p>}
          {data.more_notes ? <p className="pt-3 text-[13px] text-ev-ink-2">Only the latest are shown.</p> : null}
        </section>
      ) : null}
      <KeepNotes />
      <p className="flex gap-4 text-[13px]">
        <Link href="/app/projects?view=log" className="text-ev-ink-2 underline underline-offset-2 hover:text-ev-ink">Activity</Link>
        <Link href="/app/memory" className="text-ev-ink-2 underline underline-offset-2 hover:text-ev-ink">What assistants remember</Link>
      </p>
    </AppPage>
  );
}
