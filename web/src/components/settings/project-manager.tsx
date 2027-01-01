'use client';

import { MoreHorizontal, Pencil, Plus, Trash2, Users } from 'lucide-react';
import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Menu } from '@/components/launcher/ui';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppPageHeader, appButton } from '@/components/ui/app-page';
import { SaveToast, useSaveToast } from '@/components/ui/save-toast';
import { createProject, deleteProject, listProjects, updateProject, type ProjectSummary } from '@/lib/api/projects';
import { projectList } from '@/lib/api/use-projects';
import { ago } from '@/lib/ago';
import { GENERAL } from '@/lib/projects';
import { cn } from '@/lib/utils';
import { FirstProject } from './first-project';
import { ProjectEditor, type ProjectSave } from './project-editor';
import { ProjectPeople } from './project-people';
import type { PlaceOverview } from '@/server/project-overview';

let cache: ProjectSummary[] | null = null;

const PENDING = 'pending-';

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** Every project and General, each opening its page. `search` goes above the list, and `hideList` puts its results in the list's place. */
export function ProjectManager({ search, hideList, creating, onCreating }: { search?: ReactNode; hideList?: boolean; /** Whether the address asks for the form that makes one. */ creating?: boolean; onCreating: (creating: boolean) => void }) {
  const overview = useOverview();
  const navigate = useNavigate();
  const [items, setItemsState] = useState<ProjectSummary[] | null>(cache);
  const [editing, setEditing] = useState<string | null>(creating ? 'new' : null);
  const [peopleOf, setPeopleOf] = useState<string | null>(null);
  const [retry, setRetry] = useState<ProjectSummary | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const toast = useSaveToast();
  const local = useRef({ added: new Set<string>(), edited: new Set<string>(), deleted: new Set<string>() });
  const saves = useRef(new Map<string, { attempt: number; confirmedAttempt: number; confirmed: ProjectSummary }>());

  const setItems = (update: (current: ProjectSummary[]) => ProjectSummary[]) => {
    setItemsState((current) => {
      const next = update(current ?? []);
      cache = next;
      return next;
    });
  };

  useEffect(() => {
    const controller = new AbortController();
    void listProjects(controller.signal)
      .then((fresh) => {
        setItemsState((current) => {
          const { added, edited, deleted } = local.current;
          const mine = new Map((current ?? []).map((item) => [item.id, item]));
          const merged = fresh
            .filter((item) => !deleted.has(item.id))
            .map((item) => (edited.has(item.id) ? mine.get(item.id) ?? item : item));
          const known = new Set(merged.map((item) => item.id));
          for (const item of current ?? []) {
            if (!known.has(item.id) && !deleted.has(item.id) && (item.id.startsWith(PENDING) || added.has(item.id))) merged.push(item);
          }
          cache = merged;
          return merged;
        });
      })
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === 'AbortError') return;
        setLoadFailed(true);
        setItemsState((current) => current ?? []);
        setError('Could not load your projects. Reload the page to try again.');
      });
    return () => controller.abort();
  }, []);

  const showFound = useCallback((found: ProjectSummary[]) => {
    cache = found;
    setItemsState(found);
    void projectList.refresh();
  }, []);

  // The sidebar's New project is a link here, also from this very page.
  useEffect(() => {
    if (!creating) return;
    setError(null);
    setRetry(null);
    setConfirming(null);
    setEditing('new');
  }, [creating]);

  const close = () => {
    onCreating(false);
    setEditing(null);
    setRetry(null);
  };

  const create = (fields: ProjectSave) => {
    const pendingId = `${PENDING}${Date.now()}`;
    const pending: ProjectSummary = { id: pendingId, recordingCount: 0, ...fields };
    setItems((current) => [...current, pending]);
    close();
    setError(null);
    toast.show('Project created');
    void createProject(fields)
      .then((saved) => {
        void projectList.refresh();
        local.current.added.add(saved.id);
        setItems((current) => current.map((item) => (item.id === pendingId ? saved : item)));
      })
      .catch((cause: unknown) => {
        setItems((current) => current.filter((item) => item.id !== pendingId));
        setError(cause instanceof Error ? `Could not create the project: ${cause.message}` : 'Could not create the project.');
        setRetry(pending);
        setEditing('new');
      });
  };

  const save = (project: ProjectSummary, fields: ProjectSave) => {
    const updated = { ...project, ...fields };
    const previous = saves.current.get(project.id);
    const attempt = (previous?.attempt ?? 0) + 1;
    saves.current.set(project.id, { attempt, confirmedAttempt: previous?.confirmedAttempt ?? 0, confirmed: previous?.confirmed ?? project });
    local.current.edited.add(project.id);
    setItems((current) => current.map((item) => (item.id === project.id ? updated : item)));
    close();
    setError(null);
    toast.show();
    void updateProject(project.id, fields)
      .then(() => {
        void projectList.refresh();
        const entry = saves.current.get(project.id);
        if (entry && attempt > entry.confirmedAttempt) saves.current.set(project.id, { ...entry, confirmedAttempt: attempt, confirmed: updated });
      })
      .catch((cause: unknown) => {
        const entry = saves.current.get(project.id);
        if (!entry || entry.attempt !== attempt) return;
        setItems((current) => current.map((item) => (item.id === project.id ? entry.confirmed : item)));
        setError(cause instanceof Error ? `Could not save ${project.name}: ${cause.message}` : `Could not save ${project.name}.`);
      });
  };

  const share = (project: ProjectSummary) => {
    const shared = !project.shared;
    setItems((current) => current.map((item) => (item.id === project.id ? { ...item, shared } : item)));
    setError(null);
    toast.show(shared ? 'Your whole team can work in it' : 'No longer the whole team’s');
    return updateProject(project.id, { shared })
      .then((after) => {
        // Unsharing a teammate's project hands it back to them: it leaves this list.
        if (!after) setItems((current) => current.filter((item) => item.id !== project.id));
      })
      .catch((cause: unknown) => {
        setItems((current) => current.map((item) => (item.id === project.id ? { ...item, shared: project.shared } : item)));
        setError(cause instanceof Error ? `Could not change sharing for ${project.name}: ${cause.message}` : `Could not change sharing for ${project.name}.`);
      });
  };

  const remove = (project: ProjectSummary) => {
    if (confirming !== project.id) {
      setConfirming(project.id);
      return;
    }
    setConfirming(null);
    local.current.deleted.add(project.id);
    let index = -1;
    setItems((current) => {
      index = current.findIndex((item) => item.id === project.id);
      return current.filter((item) => item.id !== project.id);
    });
    if (editing === project.id) close();
    toast.show('Project deleted');
    void deleteProject(project.id).then(() => projectList.refresh()).catch((cause: unknown) => {
      local.current.deleted.delete(project.id);
      setItems((current) => {
        const next = [...current];
        if (next.some((item) => item.id === project.id)) return next;
        next.splice(index < 0 ? next.length : Math.min(index, next.length), 0, project);
        return next;
      });
      setError(cause instanceof Error ? `Could not delete ${project.name}: ${cause.message}` : `Could not delete ${project.name}.`);
    });
  };

  return (
    <>
      <AppPageHeader
        title="Projects"
        action={items && items.length > 0 && editing !== 'new' ? (
          <button type="button" onClick={() => { onCreating(true); setEditing('new'); }} className={appButton('secondary')}>
            <Plus className="h-4 w-4" /> New project
          </button>
        ) : null}
      />

      {error ? <AppAlert>{error}</AppAlert> : null}

      {editing === 'new' ? (
        <ProjectEditor key={retry?.id ?? 'new'} project={retry} creating onSave={create} onCancel={close} />
      ) : null}

      {search}

      {!hideList && items?.length === 0 && !loadFailed && editing !== 'new' ? (
        <FirstProject
          onFound={showFound}
          onMade={(project) => {
            local.current.added.add(project.id);
            setItems(() => [project]);
            void projectList.refresh();
            void navigate({ to: '/app/projects/$id', params: { id: project.id } });
          }}
        />
      ) : null}

      {hideList ? null : items === null ? (
        <ul aria-busy="true" aria-label="Loading projects" className="flex flex-col gap-2">
          {[0, 1, 2].map((row) => (
            <li key={row} className="h-10 animate-pulse rounded-[var(--ev-r-ctl)] bg-ev-well" />
          ))}
        </ul>
      ) : (
        <ul className="divide-y divide-ev-line border-y border-ev-line">
          {items.map((project) =>
            editing === project.id ? (
              <li key={project.id}>
                <ProjectEditor project={project} onSave={(fields) => save(project, fields)} onCancel={close} />
              </li>
            ) : peopleOf === project.id ? (
              <li key={project.id}>
                <ProjectPeople
                  project={project}
                  onTeamUse={() => share(project)}
                  onDone={() => {
                    setPeopleOf(null);
                    void listProjects().then((fresh) => setItems(() => fresh)).catch(() => setError('Could not refresh your projects. Reload the page.'));
                  }}
                  onLeft={() => {
                    setPeopleOf(null);
                    setItems((current) => current.filter((item) => item.id !== project.id));
                  }}
                />
              </li>
            ) : (
              <ProjectRow
                key={project.id}
                project={project}
                place={overview?.[project.id]}
                onPeople={() => setPeopleOf(project.id)}
                confirming={confirming === project.id}
                onEdit={() => {
                  setError(null);
                  setConfirming(null);
                  setRetry(null);
                  setEditing(project.id);
                }}
                onDelete={() => remove(project)}
                onCancelDelete={() => setConfirming(null)}
              />
            ),
          )}
          <GeneralRow place={overview?.[GENERAL]} />
        </ul>
      )}

      <SaveToast text={toast.text} />
    </>
  );
}

function ProjectRow({
  project,
  place,
  onPeople,
  confirming,
  onEdit,
  onDelete,
  onCancelDelete,
}: {
  project: ProjectSummary;
  place: PlaceOverview | undefined;
  onPeople: () => void;
  confirming: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onCancelDelete: () => void;
}) {
  const pending = project.id.startsWith(PENDING);
  // A teammate's shared project: you file into it, but only its creator and the team's owners and admins change it.
  const readOnly = project.canEdit === false;
  const menu = [
    ...(readOnly && !project.access ? [] : [{ label: 'People', icon: Users, onSelect: onPeople }]),
    ...(readOnly ? [] : [{ label: 'Edit', icon: Pencil, onSelect: onEdit }, 'separator' as const, { label: 'Delete', icon: Trash2, onSelect: onDelete, tone: 'warn' as const }]),
  ];
  const sharing = project.access === 'view' ? 'View only' : project.shared ? 'Team' : project.access ? 'Shared' : null;
  return (
    <li className={cn('flex min-h-12 items-center gap-2', pending && 'opacity-70')}>
      <Link href={`/app/projects/${encodeURIComponent(project.id)}`} className={cn(row, pending && 'pointer-events-none')}>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-ev-ink">{project.name}</span>
          {project.about ? <span className="block truncate text-[13px] text-ev-ink-2">{project.about}</span> : null}
        </span>
        {sharing ? <span className="shrink-0 text-[13px] text-ev-ink-2">{sharing}</span> : null}
        <Counts place={place} recordings={project.recordingCount} />
      </Link>
      {confirming ? (
        <span className="flex shrink-0 gap-1">
          <button type="button" onClick={onCancelDelete} className={appButton('ghost', 'sm')}>Keep</button>
          <button type="button" onClick={onDelete} className={appButton('danger', 'sm')}>Delete</button>
        </span>
      ) : menu.length ? (
        <Menu
          trigger={
            <button type="button" disabled={pending} aria-label={`Options for ${project.name}`} className={cn(appButton('ghost', 'sm'), 'w-7 px-0')}>
              <MoreHorizontal className="h-4 w-4" />
            </button>
          }
          items={menu}
        />
      ) : <span className="w-7 shrink-0" />}
    </li>
  );
}

const row = '-ml-2 flex min-w-0 flex-1 items-center gap-4 rounded-[var(--ev-r-ctl)] px-2 py-2 hover:bg-[var(--ev-hover)]';

/** What has no project: always last, and never edited or deleted. */
function GeneralRow({ place }: { place: PlaceOverview | undefined }) {
  return (
    <li className="flex min-h-12 items-center gap-2">
      <Link href={`/app/projects/${GENERAL}`} className={row}>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-ev-ink">General</span>
          <span className="block text-[13px] text-ev-ink-2">No project</span>
        </span>
        <Counts place={place} />
      </Link>
      <span className="w-7 shrink-0" />
    </li>
  );
}

function Counts({ place, recordings }: { place: PlaceOverview | undefined; recordings?: number }) {
  const counts = [place?.tasks ? plural(place.tasks, 'ticket') : null, place?.notes ? plural(place.notes, 'note') : null, recordings ? plural(recordings, 'recording') : null].filter(Boolean).join(' · ');
  return (
    <span className="hidden shrink-0 items-center gap-4 text-[13px] text-ev-ink-2 sm:flex">
      {place?.agents.length ? (
        <span className="flex max-w-40 items-center gap-1.5 text-ev-ink" title={`${place.agents.join(', ')} at work`}>
          <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-ev-leaf" />
          <span className="truncate">{place.agents.length === 1 ? place.agents[0] : `${place.agents.length} agents`}</span>
        </span>
      ) : null}
      {counts ? <span>{counts}</span> : null}
      <span className="w-12 text-right tabular-nums text-ev-ink-3">{place?.changed ? ago(place.changed) : ''}</span>
    </span>
  );
}

/** What goes on in each project, or null until it is known. */
function useOverview(): Record<string, PlaceOverview> | null {
  const [places, setPlaces] = useState<Record<string, PlaceOverview> | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/projects/overview', { cache: 'no-store', signal: controller.signal })
      .then(async (response) => { if (response.ok) setPlaces((await response.json<{ places: Record<string, PlaceOverview> }>()).places); })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  return places;
}
