import { createFileRoute } from '@tanstack/react-router';
import { ChevronDown, FolderOpen, Laptop, Mic, StickyNote, Upload, Video, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Bubble, Button, Chip, Mascot, Menu } from '@/components/launcher/ui';
import { KindIcon, kindOf } from '@/components/library/kind';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppPage, appButton } from '@/components/ui/app-page';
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
}

export const Route = createFileRoute('/app/')({
  validateSearch: (search: Record<string, unknown>): LibrarySearch => ({
    ...(FILTERS.some((f) => f.value === search.filter && f.value !== 'all') ? { filter: search.filter as Filter } : {}),
    ...(typeof search.device === 'string' && search.device ? { device: search.device } : {}),
    ...(typeof search.project === 'string' && search.project ? { project: search.project } : {}),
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
  const countFor = (f: (typeof FILTERS)[number]) => items.filter((i) => f.match(i.variant) && inScope(i)).length;

  const [composing, setComposing] = useState(false);
  const empty = !loading && !error && items.length === 0;
  const narrowed = filter !== 'all' || Boolean(device) || Boolean(project);

  return (
    <AppPage width="reading" className="gap-4">
      <header className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-round text-[26px] font-extrabold tracking-tight text-ev-ink">
            {projectLabel && project !== UNFILED ? projectLabel : 'Library'}
          </h1>
          {!loading && items.length > 0 ? (
            <p className="mt-0.5 font-round text-[13px] font-semibold text-ev-ink-2">
              {narrowed ? `${visible.length} of ` : ''}
              {items.length}
              {hasOlder ? '+' : ''} {items.length === 1 ? 'item' : 'items'}
              {narrowed && hasOlder ? ' loaded' : ''}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button type="button" className={appButton('ghost', 'sm')} aria-expanded={composing} onClick={() => setComposing(true)}>
            <StickyNote className="h-3.5 w-3.5" /> New note
          </button>
          <Link href="/app/import" className={appButton('ghost', 'sm')}>
            <Upload className="h-3.5 w-3.5" /> Import
          </Link>
        </div>
      </header>

      <KeepNotes once />

      {composing ? (
        <NoteComposer
          projects={projects ?? []}
          defaultProjectId={project && project !== UNFILED ? project : null}
          onSaved={refreshLibrary}
          onClose={() => setComposing(false)}
        />
      ) : null}

      {!empty ? (
        <div role="group" aria-label="Narrow the library" className="flex flex-col gap-2 border-b border-ev-line pb-3">
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
            {FILTERS.map((f) => (
              <Chip
                key={f.value}
                selected={filter === f.value}
                count={countFor(f)}
                onClick={() => setSearch({ filter: f.value, device, project })}
              >
                {f.label}
              </Chip>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Menu
              align="start"
              trigger={
                <button type="button" className="ev-chip shrink-0" aria-pressed={Boolean(project)} aria-label={`Project: ${projectLabel ?? 'any'}`}>
                  <FolderOpen size={13} strokeWidth={1.75} aria-hidden />
                  {projectLabel ?? 'Any project'}
                  <ChevronDown size={12} strokeWidth={2} aria-hidden />
                </button>
              }
              items={[
                { label: 'Any project', onSelect: () => setSearch({ filter, device }) },
                { label: 'No project yet', onSelect: () => setSearch({ filter, device, project: UNFILED }) },
                ...((projects ?? []).length ? (['separator'] as const) : []),
                ...(projects ?? []).map((p) => ({
                  id: p.id,
                  label: p.name,
                  icon: FolderOpen,
                  onSelect: () => setSearch({ filter, device, project: p.id }),
                })),
                'separator',
                { label: (projects ?? []).length ? 'Manage projects…' : 'Create a project…', onSelect: () => void navigate({ to: '/app/projects' }) },
              ]}
            />
            {devices.length > 1 ? (
              <Menu
                align="start"
                trigger={
                  <button type="button" className="ev-chip shrink-0" aria-pressed={Boolean(device)} aria-label={`Device: ${device ?? 'any'}`}>
                    <Laptop size={13} strokeWidth={1.75} aria-hidden />
                    {device ?? 'Any device'}
                    <ChevronDown size={12} strokeWidth={2} aria-hidden />
                  </button>
                }
                items={[
                  { label: 'Any device', onSelect: () => setSearch({ filter, project }) },
                  'separator',
                  ...devices.map(([name, n]) => ({
                    id: name,
                    label: `${name} · ${n}`,
                    icon: Laptop,
                    onSelect: () => setSearch({ filter, device: name, project }),
                  })),
                ]}
              />
            ) : null}
            {narrowed ? (
              <button type="button" onClick={() => setSearch({})} className={cn(appButton('ghost', 'sm'), 'h-[26px] px-2.5 text-[12.5px]')}>
                <X size={12} strokeWidth={2} aria-hidden /> Clear
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {error ? <AppAlert>Couldn&apos;t load your library: {error.message}</AppAlert> : null}

      {loading ? (
        <LoadingRows />
      ) : empty ? (
        <EmptyLibrary />
      ) : visible.length === 0 ? (
        <p className="py-10 text-center font-round text-sm font-semibold text-ev-ink-2">
          {hasOlder ? 'Nothing here yet with these filters. Older items may match.' : 'Nothing here with these filters.'}
        </p>
      ) : (
        <div className="flex flex-col gap-5">
          {groupByDay(visible).map(([day, group]) => (
            <section key={day} aria-label={day}>
              <h2 className="sticky top-0 z-[1] -mx-2 bg-[color-mix(in_srgb,var(--ev-paper)_92%,transparent)] px-2 py-1.5 font-round text-xs font-bold text-ev-ink-2 backdrop-blur">
                {day}
              </h2>
              <ul className="relative">
                <span aria-hidden className="absolute bottom-5 left-[22px] top-5 border-l border-dotted border-ev-line-strong" />
                {group.map((item) => (
                  <li key={`${item.kind}-${item.id}`}>
                    <LibraryRow item={item} projectName={item.projectId ? projectNames.get(item.projectId) : undefined} showProject={!project || project === UNFILED} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {!loading && hasOlder ? (
        <div className="flex justify-center pt-2">
          <Button variant="outline" loading={loadingOlder} onClick={loadOlder}>
            Show older
          </Button>
        </div>
      ) : null}
    </AppPage>
  );
}

function LibraryRow({ item, projectName, showProject }: { item: LibItem; projectName?: string; showProject: boolean }) {
  const kind = kindOf(item.variant);
  const working = item.kind === 'meeting' && item.status && !['complete', 'failed'].includes(item.status);
  const failed = item.kind === 'meeting' && item.status === 'failed';
  return (
    <Link
      href={item.href}
      className="group relative flex gap-3 rounded-[var(--ev-r-pop)] px-2 py-2.5 transition-colors hover:bg-[var(--ev-hover)]"
    >
      <span className="relative mt-px grid h-[28px] w-[28px] shrink-0 place-items-center rounded-full bg-ev-paper text-ev-ink-2 shadow-[0_0_0_1px_var(--ev-line)] group-hover:text-ev-coat">
        {working ? <Mascot size={20} state="thinking" /> : <KindIcon item={item} size={15} />}
      </span>

      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate font-round text-[14.5px] font-bold text-ev-ink">{item.title}</span>
          <span className="shrink-0 font-round text-[12px] tabular-nums text-ev-ink-3">
            {new Date(item.createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
          </span>
        </span>
        {item.subtitle ? (
          <span className="mt-0.5 line-clamp-2 text-[13.5px] leading-5 text-ev-ink-2">{item.subtitle}</span>
        ) : null}
        <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-round text-[12px] font-semibold text-ev-ink-2">
          <span>{item.platform ?? kind.label}</span>
          {item.durationSec ? (
            <span className="tabular-nums text-ev-ink-3">{formatDuration(item.durationSec * 1000)}</span>
          ) : null}
          {item.device ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-ev-well px-2 py-0.5 text-ev-ink-2">
              <Laptop size={11} strokeWidth={2} aria-hidden />
              {item.device}
            </span>
          ) : null}
          {showProject && projectName ? (
            <span className="inline-flex max-w-[14rem] items-center gap-1 rounded-full bg-ev-manila-soft px-2 py-0.5 text-ev-manila-ink">
              <FolderOpen size={11} strokeWidth={2} aria-hidden />
              <span className="truncate">{projectName}</span>
            </span>
          ) : null}
          {item.savedBy ? <span className="text-ev-ink-3">Saved by {item.savedBy}</span> : null}
          {item.authorUnknown ? <span className="text-ev-ink-3">Author not recorded</span> : null}
          {working ? <span className="text-ev-coat">Writing it down…</span> : null}
          {failed ? <span className="text-ev-warn-ink">Didn&apos;t finish</span> : null}
        </span>
      </span>

      {item.thumbUrl ? (
        <span className="hidden h-[58px] w-[92px] shrink-0 overflow-hidden rounded-[var(--ev-r-media)] bg-ev-well shadow-[0_0_0_1px_var(--ev-line),var(--ev-e-2)] sm:block">
          {item.mediaKind === 'video' ? (
            // A <video> per row would fetch every recording's metadata; the row
            // only needs to say it is a video.
            <span className="grid h-full w-full place-items-center text-ev-ink-3">
              <Video size={20} strokeWidth={1.75} aria-hidden />
            </span>
          ) : (
            <img
              src={item.thumbUrl}
              alt=""
              className="h-full w-full object-cover"
              loading="lazy"
              decoding="async"
              onError={(e) => {
                e.currentTarget.style.visibility = 'hidden';
              }}
            />
          )}
        </span>
      ) : null}
    </Link>
  );
}

function LoadingRows() {
  return (
    <div aria-label="Loading library" className="flex flex-col gap-1">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="flex animate-pulse gap-3 px-2 py-2.5">
          <div className="h-7 w-7 rounded-full bg-ev-well" />
          <div className="flex-1">
            <div className="h-3.5 w-2/5 rounded-full bg-ev-well" />
            <div className="mt-2 h-3 w-3/4 rounded-full bg-ev-well" />
            <div className="mt-2 h-3 w-1/5 rounded-full bg-ev-well" />
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyLibrary() {
  return (
    <div className="flex flex-col items-center py-16 text-center">
      <Bubble tail="bottom" className="mb-3">
        It&apos;s quiet up here. Record a voice note and I&apos;ll write it down.
      </Bubble>
      <Mascot size={72} state="idle" />
      <Link href="/app/record" className={cn(appButton('primary'), 'mt-6')}>
        <Mic className="h-4 w-4" /> New recording
      </Link>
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
