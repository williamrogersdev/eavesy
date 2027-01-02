import { useCallback, useEffect, useState } from 'react';
import { AppAlert, appButton } from '@/components/ui/app-page';
import { type VaultLogPage, vaultApi } from '@/lib/api/vault';
import { LogList } from './log-list';

/** The whole log, a page at a time: of a project (its id, or `general`), of one agent, or of everything. */
export function LogPages({ project, agent }: { project?: string; agent?: string }) {
  const [page, setPage] = useState<VaultLogPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async (before?: string) => {
    setBusy(true);
    const query = new URLSearchParams({ ...(project ? { project } : {}), ...(agent ? { agent } : {}), ...(before ? { before } : {}) });
    try {
      const next = await vaultApi<VaultLogPage>(`/log?${query}`);
      setPage((current) => ({ ...next, entries: [...(before && current ? current.entries : []), ...next.entries] }));
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The log could not be loaded.');
    } finally {
      setBusy(false);
    }
  }, [project, agent]);
  useEffect(() => { void load(); }, [load]);
  const older = page?.next_before;
  return (
    <section aria-label="Log" className="max-w-3xl">
      {error ? <AppAlert>{error}</AppAlert> : null}
      {page ? (page.entries.length ? <LogList entries={page.entries} hideProject={project !== undefined} /> : <p className="py-6 text-sm text-ev-ink-2">{agent ? 'It has logged nothing yet.' : 'Nothing logged here yet. Changes to notes, and what agents say they did, show up here.'}</p>) : error ? null : <p className="text-sm text-ev-ink-2">Loading…</p>}
      {older ? <button type="button" className={`${appButton('secondary', 'sm')} mt-3`} disabled={busy} onClick={() => void load(older)}>{busy ? 'Loading…' : 'Show older'}</button> : null}
    </section>
  );
}
