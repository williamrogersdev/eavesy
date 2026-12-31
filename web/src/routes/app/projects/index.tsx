import { createFileRoute } from '@tanstack/react-router';
import { ArrowLeft, Search } from 'lucide-react';
import { useState } from 'react';
import { ProjectManager } from '@/components/settings/project-manager';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppPage, AppPageHeader, appInput } from '@/components/ui/app-page';
import { KeepNotes } from '@/components/vault/keep-notes';
import { LogList } from '@/components/vault/log-list';
import { LogPages } from '@/components/vault/log-pages';
import { NoteRows } from '@/components/vault/note-rows';
import { useVault } from '@/components/vault/use-vault';
import { useProjects } from '@/lib/api/use-projects';
import { cn } from '@/lib/utils';

/** The way into the vault: every project and General, one search over all notes, and what happened last. */
export const Route = createFileRoute('/app/projects/')({
  validateSearch: (search: Record<string, unknown>): { view?: 'log' } => (search.view === 'log' ? { view: 'log' } : {}),
  component: ProjectsPage,
});

function ProjectsPage() {
  return Route.useSearch().view === 'log' ? (
    <AppPage>
      <Link href="/app/projects" className="inline-flex w-fit items-center gap-1 text-xs text-ev-ink-2 hover:text-ev-ink"><ArrowLeft className="h-3.5 w-3.5" /> Projects</Link>
      <AppPageHeader title="Log" description="Everything you and your agents did, in every project." />
      <LogPages />
    </AppPage>
  ) : <Overview />;
}

function Overview() {
  const { data: projects } = useProjects();
  const [query, setQuery] = useState('');
  const { data, error, move } = useVault(undefined, query);
  const searching = Boolean(query.trim());
  return (
    <AppPage>
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-5">
          <ProjectManager
            hideList={searching}
            search={
              <label className="relative block">
                <span className="sr-only">Search notes in every project</span>
                <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-ev-ink-3" />
                <input type="search" value={query} maxLength={200} onChange={(event) => setQuery(event.target.value)} placeholder="Search notes in every project" className={cn(appInput, 'pl-9')} />
              </label>
            }
          />
          {error ? <AppAlert>{error}</AppAlert> : null}
          {searching && data ? (
            <section aria-label="Notes" className="min-w-0">
              {data.notes.length ? <NoteRows notes={data.notes} projects={projects ?? []} onMove={(id, to) => void move(id, to)} /> : <p className="py-2 text-sm text-ev-ink-2">No note has all of those words.</p>}
              {data.more_notes ? <p className="pt-3 text-xs text-ev-ink-2">These are the latest. Add a word to find older ones.</p> : null}
            </section>
          ) : null}
        </div>
        <aside className="flex min-w-0 flex-col gap-5">
          <KeepNotes />
          {data?.log.length ? (
            <section aria-label="Latest log" className="min-w-0">
              <h2 className="font-round text-[15px] font-bold text-ev-ink">Latest</h2>
              <LogList entries={data.log.slice(0, 6)} />
              <Link href="/app/projects?view=log" className="text-sm font-semibold text-ev-coat hover:text-ev-coat-hover">See the whole log</Link>
            </section>
          ) : null}
          <section className="text-sm">
            <h2 className="font-round text-[15px] font-bold text-ev-ink">Memory</h2>
            <p className="mt-1 text-ev-ink-2">Short facts and preferences your assistants keep about you, for every project. <Link href="/app/memory" className="font-semibold text-ev-coat hover:text-ev-coat-hover">Review memory</Link></p>
          </section>
        </aside>
      </div>
    </AppPage>
  );
}
