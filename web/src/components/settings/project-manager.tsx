'use client';

import { FolderOpen, Inbox, Pencil, Plus, Trash2, Users } from 'lucide-react';
import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppPageHeader, appButton } from '@/components/ui/app-page';
import { SaveToast, useSaveToast } from '@/components/ui/save-toast';
import { createProject, deleteProject, listProjects, updateProject, type ProjectSummary } from '@/lib/api/projects';
import { projectList } from '@/lib/api/use-projects';
import { vaultWhen } from '@/lib/api/vault';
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
export function ProjectManager({ search, hideList }: { search?: ReactNode; hideList?: boolean }) {
  const overview = useOverview();
  const navigate = useNavigate();
  const [items, setItemsState] = useState<ProjectSummary[] | null>(cache);
  const [editing, setEditing] = useState<string | null>(null);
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

  const startNew = () => {
    setError(null);
    setRetry(null);
    setConfirming(null);
    setEditing('new');
  };

  const close = () => {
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
        description="Your agents’ vault. Open a project for its notes, files, tasks, messages, people and log. Anything without a project is in General."
        action={items && items.length > 0 && editing !== 'new' ? (
          <button type="button" onClick={startNew} className={appButton('primary')}>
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

      {hideList ? null : <PlaceRow id={GENERAL} name="General" about="What has no project yet" place={overview?.[GENERAL]} />}

      {hideList ? null : items === null ? (
        <ul aria-busy="true" aria-label="Loading projects" className="flex flex-col gap-2">
          {[0, 1, 2].map((row) => (
            <li key={row} className="h-[68px] animate-pulse rounded-[var(--ev-r-panel)] bg-ev-well" />
          ))}
        </ul>
      ) : items.length === 0 ? null : (
        <ul className="flex flex-col gap-2">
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
  const people = (
    <button type="button" onClick={onPeople} disabled={pending} aria-label={`People in ${project.name}`} title="Who can see and work in this project" className={cn(appButton('ghost', 'sm'), project.access && 'text-ev-leaf')}>
      <Users className="h-3.5 w-3.5" />
    </button>
  );
  return (
    <li
      className={cn(
        'group flex items-start gap-3 rounded-[var(--ev-r-panel)] bg-ev-raised p-3.5 shadow-[0_0_0_0.5px_var(--ev-line-strong)] transition',
        pending && 'opacity-70',
      )}
    >
      <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full bg-ev-manila-soft text-ev-manila-ink">
        <FolderOpen className="h-4 w-4" strokeWidth={1.75} />
      </span>
      <Link href={`/app/projects/${encodeURIComponent(project.id)}`} className={cn('min-w-0 flex-1', pending && 'pointer-events-none')}>
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="max-w-full truncate font-round text-[15px] font-bold text-ev-ink">{project.name}</span>
          <span className="shrink-0 text-xs text-ev-ink-2">
            {[place?.notes ? plural(place.notes, 'note') : null, place?.tasks ? plural(place.tasks, 'open task') : null, project.recordingCount ? plural(project.recordingCount, 'recording') : null].filter(Boolean).join(' · ') || 'Nothing here yet'}
          </span>
          {project.shared ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-ev-coat-soft px-2 py-0.5 text-[11.5px] font-semibold text-ev-coat">
              <Users className="h-3 w-3" />
              {readOnly ? 'Your team’s' : 'Whole team'}
            </span>
          ) : null}
          {project.access ? (
            <span className="shrink-0 rounded-full bg-ev-leaf-soft px-2 py-0.5 text-[11.5px] font-semibold text-ev-leaf">
              {project.access === 'view' ? 'With others · you can view' : 'With others'}
            </span>
          ) : null}
        </span>
        {project.about ? <span className="mt-0.5 block truncate text-[13px] text-ev-ink-2">{project.about}</span> : null}
        <Activity place={place} />
      </Link>
      <div className="flex shrink-0 items-center gap-0.5">
        {confirming ? (
          <>
            <button type="button" onClick={onCancelDelete} className={appButton('ghost', 'sm')}>
              Keep
            </button>
            <button type="button" onClick={onDelete} className={appButton('danger', 'sm')}>
              Delete
            </button>
          </>
        ) : readOnly ? (project.access ? people : null) : (
          <>
            {people}
            <button type="button" onClick={onEdit} disabled={pending} aria-label={`Edit ${project.name}`} className={appButton('ghost', 'sm')}>
              <Pencil className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onDelete}
              disabled={pending}
              aria-label={`Delete ${project.name}`}
              title="Recordings stay in your library"
              className={cn(appButton('ghost', 'sm'), 'hover:text-ev-warn-ink')}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      </div>
    </li>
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

function Activity({ place }: { place: PlaceOverview | undefined }) {
  if (!place) return null;
  const { agents, changed } = place;
  return (
    <span className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-ev-ink-2">
      {agents.length ? <span className="max-w-full truncate rounded-full bg-ev-leaf-soft px-2 py-0.5 font-semibold text-ev-leaf">{agents.slice(0, 2).join(', ')}{agents.length > 2 ? ` and ${agents.length - 2} more` : ''} at work</span> : null}
      {changed ? <span>Last change {vaultWhen(new Date(changed).toISOString())}</span> : null}
    </span>
  );
}

function PlaceRow({ id, name, about, place }: { id: string; name: string; about: string; place: PlaceOverview | undefined }) {
  return (
    <Link href={`/app/projects/${id}`} className="flex items-start gap-3 rounded-[var(--ev-r-panel)] bg-ev-well p-3.5">
      <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full bg-ev-raised text-ev-ink-2"><Inbox className="h-4 w-4" strokeWidth={1.75} /></span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-round text-[15px] font-bold text-ev-ink">{name}</span>
          <span className="text-xs text-ev-ink-2">{place ? [plural(place.notes, 'note'), place.tasks ? plural(place.tasks, 'open task') : null].filter(Boolean).join(' · ') : ''}</span>
        </span>
        <span className="mt-0.5 block text-[13px] text-ev-ink-2">{about}</span>
        <Activity place={place} />
      </span>
    </Link>
  );
}
