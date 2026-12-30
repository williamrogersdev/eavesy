import { ArrowLeft, FileText, Paperclip, Pencil, Plus, Search, Users } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { RoomAgents, RoomMessages, useRoom } from '@/components/agent-room';
import { api, NewTask, TaskList } from '@/components/agent-tasks';
import { KindIcon } from '@/components/library/kind';
import { NoteComposer } from '@/components/notes/note-composer';
import { ProjectEditor } from '@/components/settings/project-editor';
import { ProjectPeople } from '@/components/settings/project-people';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppPage, AppPageHeader, appButton, appInput } from '@/components/ui/app-page';
import { LogList } from '@/components/vault/log-list';
import { LogPages } from '@/components/vault/log-pages';
import { NoteRows } from '@/components/vault/note-rows';
import { useVault } from '@/components/vault/use-vault';
import { type ProjectSummary, updateProject } from '@/lib/api/projects';
import { refreshLibrary, useLibraryItems } from '@/lib/api/use-library';
import { projectList } from '@/lib/api/use-projects';
import { vaultWhen } from '@/lib/api/vault';
import { cn, formatBytes } from '@/lib/utils';
import type { TaskSummary } from '@/server/agent-tasks';

const REFRESH_MS = 5_000;
const NOTES = 6;
const FEW = 5;
const heading = 'font-round text-[15px] font-bold text-ev-ink';
const more = 'w-fit text-sm font-semibold text-ev-coat hover:text-ev-coat-hover';

/** A project's page, or with `view` its whole log. `project` is null for General. */
export function ProjectPage({ view, ...page }: { id: string; project: ProjectSummary | null; projects: ProjectSummary[]; view?: 'log' }) {
  const { id, project } = page;
  if (view !== 'log') return <Everything {...page} />;
  const name = project?.name ?? 'General';
  return (
    <AppPage>
      <Back href={`/app/projects/${encodeURIComponent(id)}`}>{name}</Back>
      <AppPageHeader title={`${name} log`} description="What you and the agents did here, newest first." />
      <LogPages project={id} />
    </AppPage>
  );
}

function Back({ href, children }: { href: string; children: ReactNode }) {
  return <Link href={href} className="inline-flex w-fit items-center gap-1 text-xs text-ev-ink-2 hover:text-ev-ink"><ArrowLeft className="h-3.5 w-3.5" /> {children}</Link>;
}

/** Everything in one project: notes, files, tasks, messages, people, recordings and log. */
function Everything({ id, project, projects }: { id: string; project: ProjectSummary | null; projects: ProjectSummary[] }) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<'note' | 'edit' | 'people' | null>(null);
  const [allNotes, setAllNotes] = useState(false);
  const [error, setError] = useState('');
  const { data, error: vaultError, reload, move } = useVault(id, query);
  const { room, failed, refresh } = useRoom(id);
  const name = project?.name ?? 'General';
  const viewOnly = project?.access === 'view';
  const searching = Boolean(query.trim());
  const notes = data ? (searching || allNotes ? data.notes : data.notes.slice(0, NOTES)) : null;
  const libraryHref = `/app?project=${project ? encodeURIComponent(id) : 'none'}`;

  const save = async (fields: Parameters<typeof updateProject>[1]) => {
    setError('');
    try {
      await updateProject(id, fields);
      await projectList.refresh();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That could not be saved. Try again.');
      return false;
    }
  };

  return (
    <AppPage>
      <Back href="/app/projects">Projects</Back>
      <AppPageHeader
        title={name}
        description={project ? (project.about ?? undefined) : 'What has no project yet. Move a note into one whenever you know where it belongs.'}
        action={
          <div className="flex flex-wrap gap-2">
            {project && project.canEdit !== false ? <button type="button" className={appButton('ghost')} onClick={() => setOpen('edit')}><Pencil className="h-4 w-4" /> Edit</button> : null}
            <button type="button" className={appButton('primary')} onClick={() => setOpen('note')}><Plus className="h-4 w-4" /> New note</button>
          </div>
        }
      />
      {viewOnly ? <AppAlert tone="info">You can view this project. What you add here is seen only by you.</AppAlert> : null}
      {error || vaultError ? <AppAlert>{error || vaultError}</AppAlert> : null}
      {open === 'note' ? <NoteComposer projects={projects} defaultProjectId={project ? id : null} onSaved={() => { refreshLibrary(); void reload(); }} onClose={() => setOpen(null)} /> : null}
      {open === 'edit' && project ? <ProjectEditor project={project} onCancel={() => setOpen(null)} onSave={(fields) => void save(fields).then((saved) => { if (saved) setOpen(null); })} /> : null}
      {open === 'people' && project ? (
        <ProjectPeople
          project={project}
          onTeamUse={() => void save({ shared: !project.shared })}
          onDone={() => { setOpen(null); void projectList.refresh(); void reload(); }}
          onLeft={() => { void projectList.refresh(); void navigate({ to: '/app/projects' }); }}
        />
      ) : null}
      <div className="grid items-start gap-x-8 gap-y-7 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-7">
          <ProjectTasks id={id} canAdd={!viewOnly} />
          <section aria-label="Notes" className="flex min-w-0 flex-col gap-2">
            <h2 className={heading}>Notes</h2>
            {data && (data.notes.length || searching) ? (
              <label className="relative block">
                <span className="sr-only">Search notes in {name}</span>
                <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-ev-ink-3" />
                <input type="search" value={query} maxLength={200} onChange={(event) => setQuery(event.target.value)} placeholder={`Search notes in ${name}`} className={cn(appInput, 'pl-9')} />
              </label>
            ) : null}
            {!notes ? <p role="status" className="text-sm text-ev-ink-2">Loading…</p> : notes.length ? (
              <NoteRows notes={notes} projects={projects} hideProject onMove={(note, to) => void move(note, to)} />
            ) : <p className="text-sm text-ev-ink-2">{searching ? 'No note here has all of those words.' : 'No notes yet. Your agents keep theirs here as they work, and you can write one too.'}</p>}
            {data && !searching && data.notes.length > NOTES ? <button type="button" className={more} onClick={() => setAllNotes(!allNotes)}>{allNotes ? 'Show fewer' : 'Show more notes'}</button> : null}
            {data?.more_notes && (allNotes || searching) ? <p className="text-xs text-ev-ink-2">These are the latest. Search to find older ones.</p> : null}
          </section>
          {room ? (
            <RoomMessages
              room={room}
              refresh={refresh}
              project={id}
              readers={project?.access ? (viewOnly ? 'Only your own agents read this.' : 'The others in this project and their agents read it too.') : undefined}
            />
          ) : failed ? <AppAlert>Could not load the messages. Trying again.</AppAlert> : null}
        </div>
        <aside className="flex min-w-0 flex-col gap-7">
          {room ? <RoomAgents agents={room.agents} beside empty={project ? 'No agent has worked here this week.' : 'No agent is working outside a project.'} /> : null}
          {project && (project.canEdit !== false || project.access) ? <People project={project} onOpen={() => setOpen('people')} /> : null}
          {data?.files?.length ? (
            <section aria-label="Files">
              <h2 className={heading}>Files</h2>
              <ul className="flex flex-col divide-y divide-ev-line">
                {data.files.map((file) => (
                  <li key={file.id} className="flex items-start gap-2 py-2 text-sm">
                    <Paperclip className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ev-ink-3" />
                    <div className="min-w-0">
                      <a href={`/api/vault/files/${file.id}`} download={file.name} className="block truncate font-medium text-ev-ink hover:text-ev-coat">{file.name}</a>
                      <p className="truncate text-xs text-ev-ink-2">{formatBytes(file.bytes)} · {vaultWhen(file.added_at)}</p>
                      <Link href={`/app/captures/${file.note.id}`} className="flex items-center gap-1 text-xs text-ev-ink-2 hover:text-ev-ink"><FileText className="h-3 w-3 shrink-0" /><span className="truncate">{file.note.title}</span></Link>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <Recordings id={project ? id : null} href={libraryHref} alone={!project?.access} />
          {data?.log.length ? (
            <section aria-label="Latest log">
              <h2 className={heading}>Log</h2>
              <LogList entries={data.log.slice(0, FEW)} hideProject />
              <Link href={`/app/projects/${encodeURIComponent(id)}?view=log`} className={more}>See the whole log</Link>
            </section>
          ) : null}
        </aside>
      </div>
    </AppPage>
  );
}

function ProjectTasks({ id, canAdd }: { id: string; canAdd: boolean }) {
  const navigate = useNavigate();
  const [tasks, setTasks] = useState<TaskSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [finished, setFinished] = useState(false);
  const load = useCallback(async (isCurrent: () => boolean) => {
    try {
      const next = await api<{ tasks: TaskSummary[] }>(`/api/agent-tasks?status=${finished ? 'finished' : 'unfinished'}&project=${encodeURIComponent(id)}`);
      if (!isCurrent()) return;
      setTasks(next.tasks);
      setFailed(false);
    } catch {
      if (isCurrent()) setFailed(true);
    }
  }, [id, finished]);
  useEffect(() => {
    let current = true;
    void load(() => current);
    const timer = setInterval(() => document.visibilityState === 'visible' && void load(() => current), REFRESH_MS);
    return () => { current = false; clearInterval(timer); };
  }, [load]);
  const open = (task: string) => void navigate({ to: '/app/agents', hash: task });
  return (
    <section aria-label="Tasks" className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className={heading}>{finished ? 'Finished tasks' : 'Tasks'}</h2>
        <div className="flex gap-1">
          <button type="button" className={appButton('ghost', 'sm')} onClick={() => { setTasks(null); setFinished(!finished); }}>{finished ? 'Show unfinished' : 'Show finished'}</button>
          {canAdd && !creating ? <button type="button" className={appButton('secondary', 'sm')} onClick={() => setCreating(true)}><Plus className="h-3.5 w-3.5" /> New task</button> : null}
        </div>
      </div>
      {creating ? <NewTask project={id} onClose={() => setCreating(false)} onCreated={open} /> : null}
      {failed ? <AppAlert>Could not load the tasks. Trying again.</AppAlert> : null}
      {tasks?.length ? <TaskList tasks={tasks} label="Tasks" onOpen={open} hideProject /> : tasks ? <p className="text-sm text-ev-ink-2">{finished ? 'Nothing finished yet.' : 'No open tasks. Agents add them when they split up or hand on work.'}</p> : failed ? null : <p role="status" className="text-sm text-ev-ink-2">Loading…</p>}
    </section>
  );
}

const ROLE = { view: 'can view', work: 'can work', manage: 'can manage' } as const;

function People({ project, onOpen }: { project: ProjectSummary; onOpen: () => void }) {
  const [state, setState] = useState<{ manages: boolean; people: { userId: string; name: string | null; email: string | null; role: keyof typeof ROLE | null; owner: boolean }[] } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/projects/${encodeURIComponent(project.id)}/people`, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('load');
        setState(await response.json());
        setFailed(false);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
    // The project is a new object each time the list is read again, as after its people changed.
  }, [project]);
  const inIt = state?.people.filter((person) => person.role) ?? [];
  return (
    <section aria-label="People" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className={heading}>People</h2>
        {/* Not for a teammate who can file here and was not added: who is in it is not theirs to see. The full panel carries its own name for this. */}
        {state || project.access ? <button type="button" aria-label={`People in ${project.name}`} className={appButton('secondary', 'sm')} onClick={onOpen}><Users className="h-3.5 w-3.5" /> {state && !state.manages ? 'See' : project.access ? 'Change' : 'Add people'}</button> : null}
      </div>
      {project.access && inIt.length ? (
        <ul className="flex flex-col gap-1 text-sm">
          {inIt.map((person) => <li key={person.userId} className="flex justify-between gap-2"><span className="truncate text-ev-ink">{person.name || person.email || 'Someone'}</span><span className="shrink-0 text-ev-ink-2">{person.owner ? 'owner' : person.role ? ROLE[person.role] : ''}</span></li>)}
        </ul>
      ) : project.access ? (
        <p className="text-sm text-ev-ink-2">{failed ? 'Other people are in this project. Their names could not be loaded.' : 'Loading…'}</p>
      ) : <p className="text-sm text-ev-ink-2">{project.shared ? 'Your team can file into it. Only you see what you file here.' : 'Only you. Nobody else sees anything here.'}</p>}
    </section>
  );
}

/** The newest recordings and captures filed here, which are always the reader's own. */
function Recordings({ id, href, alone }: { id: string | null; href: string; alone: boolean }) {
  const { items } = useLibraryItems();
  const here = items.filter((item) => (item.projectId ?? null) === id && item.variant !== 'note').slice(0, FEW);
  if (!here.length) return null;
  return (
    <section aria-label="Recordings">
      <h2 className={heading}>Your recordings</h2>
      {alone ? null : <p className="text-xs text-ev-ink-2">Only you see these.</p>}
      <ul className="flex flex-col py-1">
        {here.map((item) => (
          <li key={item.id}>
            <Link href={item.href} className="flex h-8 items-center gap-2 text-sm text-ev-ink hover:text-ev-coat"><KindIcon item={item} size={14} className="shrink-0 text-ev-ink-3" /><span className="truncate">{item.title}</span></Link>
          </li>
        ))}
      </ul>
      <Link href={href} className={more}>See them in the library</Link>
    </section>
  );
}
