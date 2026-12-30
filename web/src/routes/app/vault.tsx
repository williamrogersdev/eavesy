import { createFileRoute } from '@tanstack/react-router';
import { FileText, Paperclip, Plus, Search, Vault } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { NoteComposer } from '@/components/notes/note-composer';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppEmptyState, AppPage, AppPageHeader, appButton, appInput } from '@/components/ui/app-page';
import { KeepNotes } from '@/components/vault/keep-notes';
import { LogList } from '@/components/vault/log-list';
import { VaultTabs } from '@/components/vault/vault-tabs';
import { setCaptureProject } from '@/lib/api/projects';
import { refreshLibrary } from '@/lib/api/use-library';
import { useProjects } from '@/lib/api/use-projects';
import { type VaultLogPage, type VaultView, vaultApi, vaultWhen } from '@/lib/api/vault';
import { cn } from '@/lib/utils';

interface VaultSearch {
  view?: 'log';
  /** A project's id, or `general`. */
  project?: string;
}

export const Route = createFileRoute('/app/vault')({
  validateSearch: (search: Record<string, unknown>): VaultSearch => ({
    ...(search.view === 'log' ? { view: 'log' as const } : {}),
    ...(typeof search.project === 'string' && search.project ? { project: search.project } : {}),
  }),
  component: VaultPage,
});

const GENERAL = 'general';

function VaultPage() {
  const { view, project } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { data: projects } = useProjects();
  const [query, setQuery] = useState('');
  const [writing, setWriting] = useState(false);
  const place = project ? `project=${encodeURIComponent(project)}` : '';
  const placeName = project === GENERAL ? 'General' : projects?.find((one) => one.id === project)?.name;

  return (
    <AppPage>
      <AppPageHeader
        title="Vault"
        description="Where your agents keep what they know and what they did. Each project has its notes, files and log. Anything without a project is in General."
        action={<button type="button" className={appButton('primary')} onClick={() => setWriting(true)}><Plus className="h-4 w-4" /> New note</button>}
      />
      <VaultTabs current={view ?? 'notes'} project={project} />
      <nav aria-label="Projects in the vault" className="flex flex-wrap gap-1.5">
        {[{ id: undefined, name: 'Everything' }, { id: GENERAL, name: 'General' }, ...(projects ?? [])].map((one) => (
          <button
            key={one.id ?? ''}
            type="button"
            aria-pressed={project === one.id}
            onClick={() => void navigate({ search: { ...(view ? { view } : {}), ...(one.id ? { project: one.id } : {}) } })}
            className={cn('max-w-56 truncate rounded-full px-3 py-1 font-round text-[13px] font-bold transition', project === one.id ? 'bg-ev-coat-soft text-ev-coat' : 'bg-ev-well text-ev-ink-2 hover:text-ev-ink')}
          >
            {one.name}
          </button>
        ))}
        <Link href="/app/projects" className="px-2 py-1 font-round text-[13px] font-semibold text-ev-ink-2 hover:text-ev-ink">Manage projects</Link>
      </nav>
      {writing ? <NoteComposer key={project ?? ''} projects={projects ?? []} defaultProjectId={project && project !== GENERAL ? project : null} onSaved={refreshLibrary} onClose={() => setWriting(false)} /> : null}
      {view === 'log'
        ? <Log key={place} place={place} named={placeName !== undefined} />
        : <Notes key={place} place={place} query={query} setQuery={setQuery} named={placeName !== undefined} writing={writing} projectIds={new Map((projects ?? []).map((one) => [one.name, one.id]))} />}
    </AppPage>
  );
}

function Notes({ place, query, setQuery, named, writing, projectIds }: { place: string; query: string; setQuery: (query: string) => void; named: boolean; writing: boolean; projectIds: Map<string, string> }) {
  const [data, setData] = useState<VaultView | null>(null);
  const [error, setError] = useState('');
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await vaultApi<VaultView>(`?${place}${query.trim() ? `&q=${encodeURIComponent(query.trim())}` : ''}`);
      if (latest.current !== request) return;
      setData(next);
      setError('');
    } catch (cause) {
      if (latest.current === request) setError(cause instanceof Error ? cause.message : 'The vault could not be loaded.');
    }
  }, [place, query]);
  // Typing asks once it pauses. Closing the composer reads the list again, with what was written.
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), query ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [load, query, writing]);

  const file = async (id: string, projectId: string) => {
    try {
      await setCaptureProject(id, projectId);
      refreshLibrary();
      await load();
    } catch {
      setError('The note could not be moved. Try again.');
    }
  };

  return (
    <>
      <label className="relative block">
        <span className="sr-only">Search notes</span>
        <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-ev-ink-3" />
        <input type="search" value={query} maxLength={200} onChange={(event) => setQuery(event.target.value)} placeholder="Search notes" className={cn(appInput, 'pl-9')} />
      </label>
      {error ? <AppAlert>{error}</AppAlert> : null}
      {!data ? (error ? null : <p className="text-sm text-ev-ink-2">Loading…</p>) : (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <section aria-label="Notes" className="min-w-0">
            {data.notes.length ? (
              <ul className="flex flex-col divide-y divide-ev-line">
                {data.notes.map((note) => {
                  const fits = 'may_belong_to' in note ? note.may_belong_to : undefined;
                  const fitsId = fits ? projectIds.get(fits) : undefined;
                  return (
                    <li key={note.id} className="flex flex-col gap-1 py-3">
                      <Link href={`/app/captures/${note.id}`} className="flex min-w-0 items-center gap-2 font-round text-[15px] font-bold text-ev-ink hover:text-ev-coat">
                        <FileText className="h-4 w-4 shrink-0 text-ev-ink-3" /> <span className="truncate">{note.title}</span>
                      </Link>
                      <p className="line-clamp-2 break-words text-sm text-ev-ink-2">{note.excerpt}</p>
                      <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-ev-ink-2">
                        {named ? null : <span>{note.project} ·</span>}
                        <span>{note.saved_by === 'the user' ? 'You' : note.saved_by}{note.teammate && note.teammate !== note.saved_by ? ` for ${note.teammate}` : ''} · {vaultWhen(note.updated_at)}</span>
                        {note.only_you ? <span>· Only you see this</span> : null}
                        {'files' in note && note.files ? <span className="inline-flex items-center gap-0.5">· <Paperclip className="h-3 w-3" /> {note.files} {note.files === 1 ? 'file' : 'files'}</span> : null}
                        {fits && fitsId ? <button type="button" className="font-semibold text-ev-coat hover:text-ev-coat-hover" onClick={() => void file(note.id, fitsId)}>Move to {fits}</button> : null}
                      </p>
                    </li>
                  );
                })}
              </ul>
            ) : query.trim() ? <p className="py-6 text-sm text-ev-ink-2">No note here has all of those words.</p> : (
              <AppEmptyState
                icon={<Vault />}
                title={named ? 'No notes here yet' : 'Your vault is empty'}
                description="Write a note, or connect an agent such as Claude or Codex and it keeps its notes here."
                action={<Link href="/app/integrations" className={appButton('secondary', 'sm')}>Connect an agent</Link>}
              />
            )}
            {'more_notes' in data && data.more_notes ? <p className="pt-3 text-xs text-ev-ink-2">These are the latest. {named ? 'Search' : 'Pick a project or search'} to find older ones.</p> : null}
          </section>
          <aside className="flex min-w-0 flex-col gap-4">
            <KeepNotes />
            {data.log.length ? (
              <section aria-label="Latest log" className="min-w-0">
                <h2 className="font-round text-[15px] font-bold text-ev-ink">Latest</h2>
                <LogList entries={data.log.slice(0, 6)} hideProject={named} />
                <Link href={`/app/vault?view=log${place ? `&${place}` : ''}`} className="text-sm font-semibold text-ev-coat hover:text-ev-coat-hover">See the whole log</Link>
              </section>
            ) : null}
          </aside>
        </div>
      )}
    </>
  );
}

function Log({ place, named }: { place: string; named: boolean }) {
  const [page, setPage] = useState<VaultLogPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async (before?: string) => {
    setBusy(true);
    try {
      const next = await vaultApi<VaultLogPage>(`/log?${place}${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      setPage((current) => ({ ...next, entries: [...(before && current ? current.entries : []), ...next.entries] }));
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The log could not be loaded.');
    } finally {
      setBusy(false);
    }
  }, [place]);
  useEffect(() => { void load(); }, [load]);
  const older = page && 'next_before' in page ? page.next_before : undefined;
  return (
    <section aria-label="Log" className="max-w-3xl">
      {error ? <AppAlert>{error}</AppAlert> : null}
      {page ? (page.entries.length ? <LogList entries={page.entries} hideProject={named} /> : <p className="py-6 text-sm text-ev-ink-2">Nothing logged here yet. Changes to notes, and what agents say they did, show up here.</p>) : error ? null : <p className="text-sm text-ev-ink-2">Loading…</p>}
      {older ? <button type="button" className={`${appButton('secondary', 'sm')} mt-3`} disabled={busy} onClick={() => void load(older)}>{busy ? 'Loading…' : 'Show older'}</button> : null}
    </section>
  );
}
