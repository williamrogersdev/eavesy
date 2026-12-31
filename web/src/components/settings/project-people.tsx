import { useEffect, useState } from 'react';
import { Link } from '@/components/ui/app-link';
import { AppAlert, appButton, appInput } from '@/components/ui/app-page';
import type { ProjectSummary } from '@/lib/api/projects';
import { cn } from '@/lib/utils';

type Role = 'view' | 'work' | 'manage';
interface Person {
  userId: string;
  name: string | null;
  email: string | null;
  role: Role | null;
  owner: boolean;
}
interface People {
  me: string;
  manages: boolean;
  people: Person[];
}

const LEVELS: { value: Role | ''; label: string }[] = [
  { value: '', label: 'No access' },
  { value: 'view', label: 'Can view' },
  { value: 'work', label: 'Can work' },
  { value: 'manage', label: 'Can manage' },
];
const labelOf = (role: Role | null) => LEVELS.find((level) => level.value === (role ?? ''))?.label;

/** Who is in a project and what each may do there. */
export function ProjectPeople({ project, onDone, onTeamUse, onLeft }: { project: ProjectSummary; onDone: () => void; onTeamUse: () => Promise<unknown>; onLeft: () => void }) {
  const url = `/api/projects/${encodeURIComponent(project.id)}/people`;
  const [state, setState] = useState<People | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404) return setError('Only people in this project can see who is in it. Ask whoever made it to add you.');
        if (!response.ok) throw new Error('load');
        setState(await response.json<People>());
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load the people in this project. Close this and try again.');
      });
    return () => controller.abort();
  }, [url, attempt]);

  async function change(userId: string, role: Role | null) {
    setBusy(true);
    setError('');
    const response = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId, role }) }).catch(() => null);
    const body = await response?.json<{ message?: string }>().catch(() => null);
    setBusy(false);
    if (!response?.ok) {
      setError(body?.message ?? 'That did not go through. Try again.');
      return;
    }
    if (state && userId === state.me && role === null) onLeft();
    else setAttempt((n) => n + 1);
  }

  return (
    <section aria-label={`People in ${project.name}`} className="grid gap-3 rounded-[var(--ev-r-panel)] bg-ev-raised px-4 py-3 shadow-[0_0_0_0.5px_var(--ev-line-strong)]">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-round text-[15px] font-bold text-ev-ink">People in {project.name}</h2>
          <p className="text-[13px] text-ev-ink-2">They and their agents see the tasks, messages and check-ins added here from when you add the first person. Everything earlier, and your recordings, stay private.</p>
        </div>
        <button type="button" onClick={onDone} className={appButton('ghost', 'sm')}>Done</button>
      </div>
      {error ? <AppAlert>{error}</AppAlert> : null}
      {state ? (
        <>
          <ul className="divide-y divide-ev-line">
            {state.people.map((person) => {
              const name = person.name || person.email || 'Someone';
              const me = person.userId === state.me;
              return (
                <li key={person.userId} className="flex items-center justify-between gap-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-bold text-ev-ink">{name}{me ? <span className="ml-1.5 text-xs font-normal text-ev-ink-2">you</span> : null}</span>
                    {person.name && person.email ? <span className="block truncate text-[13px] text-ev-ink-2">{person.email}</span> : null}
                  </span>
                  {person.owner ? (
                    <span className="shrink-0 text-[13px] text-ev-ink-2">Owner</span>
                  ) : state.manages ? (
                    <select
                      aria-label={`What ${name} can do`}
                      value={person.role ?? ''}
                      disabled={busy}
                      onChange={(event) => void change(person.userId, LEVELS.find((level) => level.value === event.target.value)?.value || null)}
                      className={cn(appInput, 'h-8 w-36 shrink-0')}
                    >
                      {LEVELS.map((level) => <option key={level.value} value={level.value}>{level.value === '' && project.shared ? 'Name and words only' : level.label}</option>)}
                    </select>
                  ) : me ? (
                    <button type="button" disabled={busy} onClick={() => void change(person.userId, null)} className={appButton('ghost', 'sm')}>Leave project</button>
                  ) : (
                    <span className="shrink-0 text-[13px] text-ev-ink-2">{labelOf(person.role)}</span>
                  )}
                </li>
              );
            })}
          </ul>
          {state.manages ? (
            <>
              <p className="text-[13px] text-ev-ink-2">
                <strong>Can view</strong> reads the project’s notes, log, tasks and messages. <strong>Can work</strong> also adds to them. <strong>Can manage</strong> also changes who is here.
                {state.people.length < 2 ? <> Nobody else is in your team yet. <Link href="/app/team" className="underline">Invite someone</Link>.</> : null}
              </p>
              {project.canEdit !== false ? (
                <label className="flex items-start gap-2 text-[13px] text-ev-ink">
                  <input type="checkbox" checked={project.shared === true} disabled={busy} onChange={() => { setBusy(true); void onTeamUse().finally(() => { setBusy(false); setAttempt((n) => n + 1); }); }} className="mt-0.5" />
                  <span>Everyone in my team can work here</span>
                </label>
              ) : null}
            </>
          ) : null}
        </>
      ) : error ? null : <p role="status" className="text-sm text-ev-ink-2">Loading…</p>}
    </section>
  );
}
