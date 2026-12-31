import { createFileRoute } from '@tanstack/react-router';
import { Users } from 'lucide-react';
import { Link } from '@/components/ui/app-link';
import { formatDuration } from '@/lib/utils';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { Invitations } from '@/components/team/invitations';
import { TeamPeople } from '@/components/team/team-people';
import { refreshWaitingInvites } from '@/components/team/waiting-invites';
import { callTeam as call, type Change, type InTeam, teamSchema, type TeamState } from '@/lib/api/team';
import { SettingsTabs } from '@/components/settings/settings-tabs';
import { AppAlert, AppEmptyState, AppPage, AppPageHeader, AppSection, appButton, appInput } from '@/components/ui/app-page';

export const Route = createFileRoute('/app/team')({ component: TeamPage });

const recordingsSchema = z.object({
  nextBefore: z.number().nullable(),
  items: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      startedAt: z.number(),
      durationSec: z.number().nullable(),
      status: z.string(),
      ownerName: z.string().nullable(),
      ownerEmail: z.string().nullable(),
    }),
  ),
});
type TeamRecording = z.infer<typeof recordingsSchema>['items'][number];

function TeamPage() {
  const [state, setState] = useState<TeamState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const response = await fetch('/api/team');
    if (!response.ok) throw new Error('Could not load your team.');
    setState(teamSchema.parse(await response.json()));
    // The banner on every other page shows the same invitations.
    void refreshWaitingInvites();
  }, []);

  useEffect(() => {
    void load().catch(() => setError('Could not load your team. Refresh to retry.'));
  }, [load]);

  /** Runs one change, then reloads; a failure shows the reason and leaves the page as it was. */
  const change = useCallback(async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That didn’t work. Try again.');
      setBusy(false);
      return false;
    }
    await load().catch(() => setError('Saved, but this page could not refresh. Reload to see it.'));
    setBusy(false);
    return true;
  }, [load]);

  return (
    <AppPage width="reading">
      <SettingsTabs />
      <AppPageHeader title="Team" description={state?.team ? undefined : 'One account for your company or team.'} />
      {error ? <AppAlert>{error}</AppAlert> : null}
      {state ? <Invitations state={state} busy={busy} change={change} /> : null}
      {!state ? (
        error ? null : <p role="status" className="text-sm text-ev-ink-2">Loading…</p>
      ) : state.team ? (
        <Team state={state} busy={busy} change={change} />
      ) : (
        <NoTeam email={state.email ?? null} invitations={state.invitations} busy={busy} change={change} />
      )}
    </AppPage>
  );
}

function NoTeam({ email, invitations, busy, change }: { email: string | null; invitations: Extract<TeamState, { team: null }>['invitations']; busy: boolean; change: Change }) {
  const [name, setName] = useState('');
  const create = (event: FormEvent) => {
    event.preventDefault();
    void change(() => call('POST', '/api/team', { name }));
  };
  return (
    <div className="flex max-w-2xl flex-col gap-5">
      <AppSection title="Start a team">
        <form onSubmit={create} className="flex gap-2">
          <input
            aria-label="Team name"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            placeholder="Company or team name"
            className={appInput}
          />
          <button type="submit" disabled={busy || !name.trim()} className={appButton('primary')}>Create team</button>
        </form>
      </AppSection>
      {invitations.length === 0 ? (
        <AppEmptyState
          icon={<Users />}
          title="Joining someone else’s team?"
          description={email
            ? `Ask them to invite ${email}, the address you’re signed in with. The invitation shows up here.`
            : 'Ask them to invite the email address you sign in with. The invitation shows up here.'}
        />
      ) : null}
    </div>
  );
}

function Team({ state, busy, change }: { state: InTeam; busy: boolean; change: Change }) {
  const { team, members } = state;
  const manages = team.role !== 'member';
  const [name, setName] = useState(team.name);
  const [confirming, setConfirming] = useState<'leave' | 'delete' | null>(null);
  useEffect(() => setName(team.name), [team.name]);

  return (
    <div className="flex max-w-2xl flex-col gap-5">
      <TeamPeople state={state} busy={busy} change={change} />

      <AppSection title="Name">
        {manages ? (
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void change(() => call('PATCH', '/api/team', { name }));
            }}
          >
            <input aria-label="Team name" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} className={appInput} />
            {name.trim() && name.trim() !== team.name ? (
              <button type="submit" disabled={busy} className={appButton('primary')}>Save</button>
            ) : null}
          </form>
        ) : (
          <p className="text-sm text-ev-ink">{team.name}</p>
        )}
      </AppSection>

      <TeamContextSection team={team} manages={manages} busy={busy} change={change} />

      <AppSection title="Your recordings">
        <label className="flex items-start gap-2 text-sm text-ev-ink">
          <input type="checkbox" className="mt-1" checked={team.sharesRecordings} disabled={busy} onChange={(event) => { const sharesRecordings = event.target.checked; void change(() => call('PATCH', '/api/team', { sharesRecordings })); }} />
          <span>Let the team’s owners and admins see recordings I made since I joined. Off unless you turn it on.</span>
        </label>
        <p className="text-[13px] text-ev-ink-2">To work on something together, open <Link href="/app/projects" className="underline">Projects</Link> and add people to one.</p>
      </AppSection>

      {manages ? <TeamRecordings /> : null}

      <AppSection title="Leave">
        {confirming ? (
          <div className="flex flex-col gap-2 rounded-[var(--ev-r-panel)] bg-ev-warn-soft px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-ev-warn-ink">
              {confirming === 'delete'
                ? `Delete ${team.name} for all ${members.length}? This can’t be undone.`
                : members.length === 1
                  ? `You’re the only one here, so leaving deletes ${team.name}.`
                  : `Leave ${team.name}? You’d need a new invitation to come back.`}
            </p>
            <span className="flex shrink-0 gap-2">
              <button type="button" onClick={() => setConfirming(null)} className={appButton('ghost', 'sm')}>Cancel</button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void change(() => call('DELETE', confirming === 'delete' ? '/api/team?everyone=1' : '/api/team')).then((done) => { if (done) setConfirming(null); })}
                className={appButton('danger', 'sm')}
              >
                {confirming === 'delete' ? 'Delete team' : 'Leave team'}
              </button>
            </span>
          </div>
        ) : (
          <div className="flex gap-2">
            <button type="button" onClick={() => setConfirming('leave')} className={appButton('secondary', 'sm')}>Leave team</button>
            {team.role === 'owner' && members.length > 1 ? (
              <button type="button" onClick={() => setConfirming('delete')} className={appButton('ghost', 'sm')}>Delete team for everyone</button>
            ) : null}
          </div>
        )}
      </AppSection>
    </div>
  );
}

/** Teammates' recordings since they joined, for owners and admins. Opening one shows it read-only. */
function TeamRecordings() {
  const [items, setItems] = useState<TeamRecording[] | null>(null);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);

  const page = useCallback(async (before: number | null) => {
    const response = await fetch(`/api/team/recordings?limit=50${before ? `&before=${before}` : ''}`);
    if (!response.ok) throw new Error('load');
    return recordingsSchema.parse(await response.json());
  }, []);

  useEffect(() => {
    let live = true;
    void page(null)
      .then((parsed) => {
        if (!live) return;
        setItems(parsed.items);
        setNextBefore(parsed.nextBefore);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [page]);

  const more = () => {
    if (nextBefore === null) return;
    setLoadingMore(true);
    void page(nextBefore)
      .then((parsed) => {
        setItems((current) => [...(current ?? []), ...parsed.items.filter((item) => !current?.some((seen) => seen.id === item.id))]);
        setNextBefore(parsed.nextBefore);
      })
      .catch(() => setFailed(true))
      .finally(() => setLoadingMore(false));
  };

  return (
    <AppSection title="Team recordings" description="What teammates who chose to share recorded since they joined. You can read and play them; only the person who recorded one can change or delete it.">
      {failed ? (
        <p className="text-sm text-ev-ink-2">Couldn’t load the team’s recordings. Refresh to retry.</p>
      ) : !items ? (
        <p role="status" className="text-sm text-ev-ink-2">Loading…</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-ev-ink-2">Nothing here. Recordings show up once a teammate chooses to share theirs, on this page.</p>
      ) : (
        <ul className="divide-y divide-ev-line rounded-[var(--ev-r-panel)] bg-ev-raised shadow-[0_0_0_0.5px_var(--ev-line-strong)]">
          {items.map((item) => (
            <li key={item.id}>
              <Link href={`/app/meetings/${encodeURIComponent(item.id)}`} className="flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-ev-well">
                <span className="min-w-0">
                  <span className="block truncate font-round text-sm font-bold text-ev-ink">{item.title}</span>
                  <span className="block truncate text-[13px] text-ev-ink-2">
                    {item.ownerName || item.ownerEmail || 'A teammate'} · {new Date(item.startedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
                    {item.durationSec ? ` · ${formatDuration(item.durationSec * 1000)}` : ''}
                  </span>
                </span>
                {item.status !== 'complete' ? <span className="shrink-0 text-xs text-ev-ink-2">{item.status}</span> : null}
              </Link>
            </li>
          ))}
        </ul>
      )}
      {items && nextBefore !== null ? (
        <button type="button" disabled={loadingMore} onClick={more} className={appButton('secondary', 'sm')}>
          {loadingMore ? 'Loading…' : 'Show older'}
        </button>
      ) : null}
    </AppSection>
  );
}

/** What the team does and its terms: every member's transcripts and notes use them. Owners and admins edit; members see them. */
function TeamContextSection({ team, manages, busy, change }: { team: InTeam['team']; manages: boolean; busy: boolean; change: Change }) {
  const savedAbout = team.about ?? '';
  const savedTerms = (team.vocabulary ?? []).join(', ');
  const [about, setAbout] = useState(savedAbout);
  const [terms, setTerms] = useState(savedTerms);
  useEffect(() => setAbout(savedAbout), [savedAbout]);
  useEffect(() => setTerms(savedTerms), [savedTerms]);
  const dirty = about !== savedAbout || terms !== savedTerms;
  const description = 'Every teammate’s transcripts and notes use this, in any project. Share a project from Projects to give the team its words too.';

  if (!manages) {
    return (
      <AppSection title="Team context" description={description}>
        {savedAbout || savedTerms ? (
          <div className="flex flex-col gap-1 text-sm text-ev-ink">
            {savedAbout ? <p className="whitespace-pre-wrap">{savedAbout}</p> : null}
            {savedTerms ? <p className="text-ev-ink-2">Terms: {savedTerms}</p> : null}
          </div>
        ) : (
          <p className="text-sm text-ev-ink-2">Nothing yet. The team’s owners and admins can add it.</p>
        )}
      </AppSection>
    );
  }
  return (
    <AppSection title="Team context" description={description}>
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const vocabulary = terms.split(/[,;\n]/).map((term) => term.trim()).filter(Boolean);
          void change(() => call('PATCH', '/api/team', { about: about.trim() || null, vocabulary }));
        }}
      >
        <textarea
          aria-label="What the team does"
          value={about}
          maxLength={600}
          rows={3}
          onChange={(event) => setAbout(event.target.value)}
          placeholder="What the company does, its products and customers. e.g. Acme makes billing software for dentists."
          className={`${appInput} h-auto py-2`}
        />
        <input
          aria-label="Team terms"
          value={terms}
          onChange={(event) => setTerms(event.target.value)}
          placeholder="Names and terms to spell right, separated by commas"
          className={appInput}
        />
        {dirty ? (
          <span>
            <button type="submit" disabled={busy} className={appButton('primary', 'sm')}>Save</button>
          </span>
        ) : null}
      </form>
    </AppSection>
  );
}
