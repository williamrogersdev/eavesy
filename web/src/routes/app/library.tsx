import { createFileRoute } from '@tanstack/react-router';
import { ChevronDown, Plus, Video } from 'lucide-react';
import { useMemo } from 'react';
import { Mascot, Menu } from '@/components/launcher/ui';
import { KindIcon, kindOf } from '@/components/library/kind';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppEmptyState, AppPage, AppPageHeader, appButton } from '@/components/ui/app-page';
import { KeepNotes } from '@/components/vault/keep-notes';
import { NoteComposer } from '@/components/notes/note-composer';
import { type LibItem, type LibVariant, refreshLibrary, useLibraryItems } from '@/lib/api/use-library';
import { useProjects } from '@/lib/api/use-projects';
import { cn, formatDuration } from '@/lib/utils';

type Filter = 'all' | 'meeting' | 'voice' | 'note' | 'screens';

/** The same types, in the same order, as the Mac app's list (desktop/DESIGN.md: All, Voice, Meetings, Screens, Notes). */
const FILTERS: { value: Filter; label: string; match: (v: LibVariant) => boolean }[] = [
  { value: 'all', label: 'All', match: () => true },
  { value: 'voice', label: 'Voice notes', match: (v) => v === 'voice' || v === 'audio' },
  { value: 'meeting', label: 'Meetings', match: (v) => v === 'meeting' },
  { value: 'screens', label: 'Screens', match: (v) => v === 'screenshot' || v === 'screen' || v === 'video' || v === 'image' },
  { value: 'note', label: 'Notes', match: (v) => v === 'note' },
];

/** `?project=none` lists what isn't filed anywhere yet. */
const UNFILED = 'none';

interface LibrarySearch {
  filter?: Filter;
  device?: string;
  project?: string;
  new?: 'note';
}

export const Route = createFileRoute('/app/library')({
  validateSearch: (search: Record<string, unknown>): LibrarySearch => ({
    ...(FILTERS.some((f) => f.value === search.filter && f.value !== 'all') ? { filter: search.filter as Filter } : {}),
    ...(typeof search.device === 'string' && search.device ? { device: search.device } : {}),
    ...(typeof search.project === 'string' && search.project ? { project: search.project } : {}),
    ...(search.new === 'note' ? { new: 'note' } : {}),
  }),
  component: LibraryPage,
});

function LibraryPage() {
  const { items, loading, error, hasOlder, loadingOlder, loadOlder } = useLibraryItems();
  const { data: projects } = useProjects();
  const navigate = Route.useNavigate();
  const search = Route.useSearch();
  const filter: Filter = search.filter ?? 'all';
  const device = search.device;
  const project = search.project;

  const setSearch = (next: LibrarySearch) =>
    void navigate({
      search: {
        ...(next.filter && next.filter !== 'all' ? { filter: next.filter } : {}),
        ...(next.device ? { device: next.device } : {}),
        ...(next.project ? { project: next.project } : {}),
        ...(next.new ? { new: next.new } : {}),
      },
      replace: true,
    });

  const devices = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) if (item.device) counts.set(item.device, (counts.get(item.device) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [items]);

  const projectNames = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p.name])), [projects]);
  const projectLabel = project === UNFILED ? 'No project' : project ? projectNames.get(project) ?? 'Project' : null;

  const inScope = (item: LibItem) =>
    (!device || item.device === device) &&
    (!project || (project === UNFILED ? !item.projectId : item.projectId === project));
  const typeFilter = FILTERS.find((f) => f.value === filter)!;
  const visible = items.filter((item) => typeFilter.match(item.variant) && inScope(item));

  const empty = !loading && !error && items.length === 0;
  const narrowed = filter !== 'all' || Boolean(device) || Boolean(project);

  return (
    <AppPage className="gap-4">
      <AppPageHeader
        title="Library"
        action={
          <button type="button" className={appButton('secondary')} aria-expanded={search.new === 'note'} onClick={() => setSearch({ ...search, new: 'note' })}>
            <Plus className="h-4 w-4" /> New note
          </button>
        }
      />

      <KeepNotes once />

      {search.new === 'note' ? (
        <NoteComposer
          projects={projects ?? []}
          defaultProjectId={project && project !== UNFILED ? project : null}
          onSaved={refreshLibrary}
          onClose={() => setSearch({ filter, device, project })}
        />
      ) : null}

      {!empty ? (
        <div role="group" aria-label="Narrow the library" className="flex items-end justify-between gap-4 border-b border-ev-line">
          <div className="-mb-px flex min-w-0 flex-1 gap-4 overflow-x-auto">
            {FILTERS.map((f) => (
              <button
                key={f.value}
                type="button"
                aria-pressed={filter === f.value}
                onClick={() => setSearch({ filter: f.value, device, project })}
                className={cn('shrink-0 border-b-2 pb-2 text-[13px]', filter === f.value ? 'border-ev-ink font-medium text-ev-ink' : 'border-transparent text-ev-ink-2 hover:text-ev-ink')}
              >
                {f.label}
              </button>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-1 pb-1">
            {narrowed ? (
              <button type="button" onClick={() => setSearch({})} className={appButton('ghost', 'sm')}>
                Clear
              </button>
            ) : null}
            <Menu
              align="end"
              trigger={
                <button type="button" className={cn(appButton('ghost', 'sm'), project && 'text-ev-ink')} aria-label={`Project: ${projectLabel ?? 'any'}`}>
                  <span className="max-w-40 truncate">{projectLabel ?? 'Project'}</span>
                  <ChevronDown size={13} aria-hidden />
                </button>
              }
              items={[
                { label: 'Any project', onSelect: () => setSearch({ filter, device }) },
                { label: 'No project', onSelect: () => setSearch({ filter, device, project: UNFILED }) },
                ...((projects ?? []).length ? (['separator'] as const) : []),
                ...(projects ?? []).map((p) => ({
                  id: p.id,
                  label: p.name,
                  onSelect: () => setSearch({ filter, device, project: p.id }),
                })),
              ]}
            />
            {devices.length > 1 ? (
              <Menu
                align="end"
                trigger={
                  <button type="button" className={cn(appButton('ghost', 'sm'), device && 'text-ev-ink')} aria-label={`Device: ${device ?? 'any'}`}>
                    <span className="max-w-40 truncate">{device ?? 'Device'}</span>
                    <ChevronDown size={13} aria-hidden />
                  </button>
                }
                items={[
                  { label: 'Any device', onSelect: () => setSearch({ filter, project }) },
                  'separator',
                  ...devices.map(([name, n]) => ({
                    id: name,
                    label: `${name} · ${n}`,
                    onSelect: () => setSearch({ filter, device: name, project }),
                  })),
                ]}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {error ? <AppAlert>Couldn&apos;t load your library: {error.message}</AppAlert> : null}

      {loading ? (
        <LoadingRows />
      ) : empty ? (
        <AppEmptyState title="Nothing here yet" action={<Link href="/app/record" className={appButton('primary')}>New recording</Link>} />
      ) : visible.length === 0 ? (
        <p className="py-6 text-sm text-ev-ink-2">
          {hasOlder ? 'Nothing recent matches. Older items may.' : 'Nothing matches.'}
        </p>
      ) : (
        <div className="flex flex-col gap-6">
          {groupByDay(visible).map(([day, group]) => (
            <section key={day} aria-label={day}>
              <h2 className="pb-1 text-[13px] font-medium text-ev-ink-2">{day}</h2>
              <ul className="border-t border-ev-line">
                {group.map((item) => (
                  <li key={`${item.kind}-${item.id}`} className="border-b border-ev-line">
                    <LibraryRow item={item} projectName={item.projectId ? projectNames.get(item.projectId) : undefined} showProject={!project || project === UNFILED} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {!loading && hasOlder ? (
        <button type="button" disabled={loadingOlder} onClick={loadOlder} className={cn(appButton('secondary'), 'self-start')}>
          {loadingOlder ? 'Loading…' : 'Show older'}
        </button>
      ) : null}
    </AppPage>
  );
}

function LibraryRow({ item, projectName, showProject }: { item: LibItem; projectName?: string; showProject: boolean }) {
  const working = item.kind === 'meeting' && item.status && !['complete', 'failed'].includes(item.status);
  const failed = item.kind === 'meeting' && item.status === 'failed';
  const details = [
    item.platform ?? kindOf(item.variant).label,
    item.durationSec ? formatDuration(item.durationSec * 1000) : null,
    item.device,
    item.savedBy ? `Saved by ${item.savedBy}` : null,
    item.authorUnknown ? 'Author not recorded' : null,
  ].filter(Boolean);
  return (
    <Link href={item.href} className="-mx-2 flex items-center gap-3 rounded-[var(--ev-r-ctl)] px-2 py-2 hover:bg-[var(--ev-hover)]">
      {item.thumbUrl && item.mediaKind !== 'video' ? (
        <img
          src={item.thumbUrl}
          alt=""
          className="h-9 w-12 shrink-0 rounded-[4px] bg-ev-well object-cover"
          loading="lazy"
          decoding="async"
          onError={(e) => {
            e.currentTarget.style.visibility = 'hidden';
          }}
        />
      ) : (
        <span className="grid h-9 w-12 shrink-0 place-items-center rounded-[4px] bg-ev-well text-ev-ink-2">
          {working ? <Mascot size={20} state="thinking" /> : item.mediaKind === 'video' ? <Video size={16} strokeWidth={1.75} aria-hidden /> : <KindIcon item={item} size={16} />}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-ev-ink">{item.title}</span>
        <span className="block truncate text-[13px] text-ev-ink-2">
          {working ? 'Transcribing… ' : null}
          {failed ? <span className="text-ev-warn-ink">Didn&apos;t finish. </span> : null}
          {item.subtitle || details.join(' · ')}
        </span>
      </span>
      {item.subtitle ? <span className="hidden max-w-56 shrink-0 truncate text-[13px] text-ev-ink-3 md:block">{details.join(' · ')}</span> : null}
      {showProject ? <span className="hidden w-28 shrink-0 truncate text-[13px] text-ev-ink-2 sm:block">{projectName}</span> : null}
      <span className="w-16 shrink-0 text-right text-[13px] tabular-nums text-ev-ink-3">
        {new Date(item.createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
      </span>
    </Link>
  );
}

function LoadingRows() {
  return (
    <div role="status" aria-label="Loading library" className="flex flex-col border-t border-ev-line">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="flex h-[53px] animate-pulse items-center gap-3 border-b border-ev-line">
          <div className="h-9 w-12 rounded-[4px] bg-ev-well" />
          <div className="h-3 w-2/5 rounded bg-ev-well" />
        </div>
      ))}
    </div>
  );
}

function dayLabel(ms: number): string {
  const date = new Date(ms);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  const sixDaysAgo = new Date();
  sixDaysAgo.setDate(today.getDate() - 6);
  if (date > sixDaysAgo) return date.toLocaleDateString(undefined, { weekday: 'long' });
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}

function groupByDay(items: LibItem[]): [string, LibItem[]][] {
  const groups = new Map<string, LibItem[]>();
  for (const item of items) {
    const day = dayLabel(item.createdAt);
    groups.set(day, [...(groups.get(day) ?? []), item]);
  }
  return [...groups];
}
