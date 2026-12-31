'use client';

import { Check, Copy } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { Link } from '@/components/ui/app-link';
import { AppAlert, appButton, appInput } from '@/components/ui/app-page';
import { createProject, listProjects, type ProjectSummary } from '@/lib/api/projects';
import { PROJECT_LIMITS } from '@/lib/projects';
import { cn } from '@/lib/utils';

const ASK = 'Make an Eavesy project for the work we’re doing here. Keep your notes, files, tasks and log in it from now on.';

/** The Projects page before there is one: what a project is for, and two ways to make it. */
export function FirstProject({ onMade, onFound }: { onMade: (project: ProjectSummary) => void; onFound: (projects: ProjectSummary[]) => void }) {
  const ids = useId();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // An agent may have made one while this page was out of sight. A name being typed is left alone.
  const idle = !busy && !name.trim();
  useEffect(() => {
    if (!idle) return;
    let current = true;
    const look = () => {
      if (document.visibilityState !== 'visible') return;
      void listProjects().then((projects) => { if (current && projects.length) onFound(projects); }).catch(() => undefined);
    };
    window.addEventListener('focus', look);
    document.addEventListener('visibilitychange', look);
    look();
    return () => {
      current = false;
      window.removeEventListener('focus', look);
      document.removeEventListener('visibilitychange', look);
    };
  }, [idle, onFound]);

  const create = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      onMade(await createProject({ name: name.trim() }));
    } catch (cause) {
      setError(cause instanceof Error ? `Could not create the project: ${cause.message}` : 'Could not create the project.');
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(ASK);
      setCopied(true);
    } catch {
      setError('Could not copy it. Select the text and copy it yourself.');
    }
  };

  return (
    <section aria-labelledby={`${ids}-title`} className="flex flex-col gap-5 rounded-[var(--ev-r-panel)] bg-ev-well p-5">
      <div>
        <h2 id={`${ids}-title`} className="font-round text-lg font-bold text-ev-ink">Make your first project</h2>
        <p className="mt-1 max-w-prose text-sm text-ev-ink-2">
          One for each repo, client or product. Its notes, files, tasks and log stay on one page, so an agent on any computer can pick up where the last one stopped. You can add people to it later.
        </p>
      </div>
      {error ? <AppAlert>{error}</AppAlert> : null}
      <form onSubmit={(event) => { event.preventDefault(); void create(); }}>
        <label htmlFor={`${ids}-name`} className="font-round text-[13px] font-bold text-ev-ink">Name it yourself</label>
        <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
          <input id={`${ids}-name`} value={name} maxLength={PROJECT_LIMITS.name} autoComplete="off" onChange={(event) => setName(event.target.value)} placeholder="Website redesign" className={cn(appInput, 'min-w-0 shrink-0 sm:shrink sm:flex-1')} />
          <button type="submit" disabled={busy || !name.trim()} className={appButton('primary')}>{busy ? 'Creating…' : 'Create project'}</button>
        </div>
      </form>
      <div>
        <h3 className="font-round text-[13px] font-bold text-ev-ink">Or ask an agent, in the folder it works in</h3>
        <div className="mt-1.5 flex flex-col gap-2 sm:flex-row sm:items-center">
          <p className="min-w-0 flex-1 rounded-[var(--ev-r-ctl)] bg-ev-raised px-3 py-2 text-sm text-ev-ink">{ASK}</p>
          <button type="button" onClick={() => void copy()} className={appButton('secondary')}>{copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}{copied ? 'Copied' : 'Copy'}</button>
        </div>
        <p className="mt-2 text-xs text-ev-ink-2">The agent has to be connected to Eavesy and allowed to write. <Link href="/app/integrations" className="font-semibold text-ev-coat hover:text-ev-coat-hover">Connect an agent</Link></p>
      </div>
    </section>
  );
}
