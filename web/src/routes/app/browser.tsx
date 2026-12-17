import { BrowserAgentSetup } from '@/components/browser-agent-setup';
import type { ResearchSource } from '@/lib/cloud-computer';
import { CloudComputer } from '@/components/cloud-computer';
import { FreightSearch } from '@/components/freight-search';
import { BrowserHandoff } from '@/components/browser-handoff';
import { createFileRoute } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppPage, AppPageHeader, appButton, appInput } from '@/components/ui/app-page';
import { browserCsv } from '@/lib/browser-export';
import type { BrowserJob } from '@/server/browser-jobs';

export const Route = createFileRoute('/app/browser')({ component: BrowserPage });

function downloadResults(job: BrowserJob) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([browserCsv(job.results)], { type: 'text/csv;charset=utf-8' }));
  link.download = 'eavesy-' + job.id + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function BrowserPage() {
  const [jobs, setJobs] = useState<BrowserJob[] | null>(null);
  const [sheet, setSheet] = useState<{ content: string } | ResearchSource>();
  function prepare(rows: string[][]) {
    setSheet({ content: rows.map(row => row.map(cell => cell.replace(/[\p{Cc}\p{Cf}]+/gu, ' ')).join('\t')).join('\n') });
  }
  const [pages, setPages] = useState('');
  const [detail, setDetail] = useState<BrowserJob | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const response = await fetch('/api/browser-jobs', { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const list: BrowserJob[] = await response.json();
      if (generation.current === request) {
        const selected = window.location.hash.slice(1);
        const index = list.findIndex((entry) => entry.id === selected);
        if (index > 0) list.unshift(...list.splice(index, 1));
        setJobs(list);
        setRefreshFailed(false);
      }
    } catch {
      if (generation.current === request) setRefreshFailed(true);
    }
  }, []);
  const linked = useRef('');
  useEffect(() => {
    const follow = () => {
      linked.current = window.location.hash.slice(1);
      void refresh();
    };
    follow();
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, [refresh]);
  useEffect(() => {
    if (linked.current && jobs?.[0]?.id === linked.current) {
      document.getElementById(linked.current)?.scrollIntoView({ block: 'start' });
      linked.current = '';
    }
  }, [jobs]);
  const running = jobs?.some((job) => ['queued', 'running'].includes(job.state));
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 6000);
    return () => clearInterval(timer);
  }, [refresh, running]);

  async function loadResult(id: string) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/browser-jobs?id=' + encodeURIComponent(id), { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const [item]: BrowserJob[] = await response.json();
      if (!item) throw new Error();
      setDetail(item);
    } catch { setError('Results unavailable. Refresh the job list.'); }
    finally { setBusy(false); }
  }

  async function submit(action: string, id?: string) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/browser-jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(id ? { action, id } : { action, urls: pages.split('\n').map((s) => s.trim()).filter(Boolean) }),
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => null) as { error?: string } | null;
        setError(detail?.error || 'Could not update this job.');
        return;
      }
      if (!id) setPages('');
      if (action === 'delete') setDetail(null);
      await refresh();
    } catch { setError('Connection interrupted. Check the status before trying again.'); }
    finally { setBusy(false); }
  }

  return <AppPage width="reading">
    <AppPageHeader title="Cloud browser" description="Read public pages while your Mac is closed. Review every address before starting." />
    <BrowserAgentSetup />
    <section className="grid gap-3 rounded-2xl border border-ev-line p-5">
      <label className="text-sm font-semibold" htmlFor="pages">Public HTTPS addresses · one per line, up to 50</label>
      <textarea id="pages" rows={3} className={appInput} value={pages} disabled={busy}
        placeholder="https://www.python.org/" onChange={(event) => setPages(event.target.value)} />
      <p className="text-sm text-ev-ink-2">Use public links without private codes or query strings. Pages load without sign-ins or JavaScript. Results expire after 24 hours.</p>
      <div className="flex flex-wrap gap-2">
        <button className={appButton('primary')} disabled={busy || !pages.trim()} onClick={() => void submit('prepare')}>Review pages</button>
        <button className={appButton('secondary')} disabled={busy || !pages.trim()}
          onClick={() => setSheet({ urls: pages.split('\n').map(s => s.trim()).filter(Boolean) })}>Review for cloud spreadsheet</button>
      </div>
    </section>
    <CloudComputer sheet={sheet} />
    <FreightSearch prepare={prepare} plan={setSheet} />
    <div><button className={appButton('secondary', 'sm')} onClick={() => void refresh()}>Refresh jobs</button></div>
    {refreshFailed && <p role="alert">Could not refresh jobs. Try again.</p>}
    {error && <p role="alert" className="text-ev-warn-ink">{error}</p>}
    {jobs === null ? <p>Loading jobs…</p> : !jobs.length ? <p>No recent jobs.</p> : null}
    {jobs?.map((job) => {
      const active = ['review', 'running', 'queued', 'paused'].includes(job.state);
      return <section key={job.id} id={job.id} className="grid gap-3 rounded-2xl border border-ev-line p-5">
        <div className="flex flex-wrap justify-between gap-2 text-sm">
          <strong>{job.connection ? <>Agent · <bdi>{job.connection}</bdi></> : 'Your request'} · {job.id.slice(0, 8)}</strong>
          <span>{job.state === 'review' ? 'Awaiting review' : job.state} · {job.completed}/{job.urls.length}</span>
        </div>
        {job.state !== 'review' && <progress className="w-full accent-current" aria-label="Pages processed" value={job.completed} max={job.urls.length} />}
        {job.state === 'paused' && <p className="text-sm">Resume retries the first unfinished page. This job and its saved pages expire {new Date(job.expiresAt).toLocaleString()}.</p>}
        {job.state === 'paused' && job.completed < job.urls.length && <BrowserHandoff key={job.completed} job={job} refresh={refresh} />}
        {job.urls.map((url, i) => {
          const result = detail?.id === job.id ? detail.results[i] : undefined;
          return <div key={url} className="break-all font-mono text-sm">
            {url}
            {job.state === 'running' && i === job.completed && <span className="font-sans"> · Reading…</span>}
            {result?.failed && <span className="text-ev-warn-ink"> · Couldn’t read this page</span>}
            {result?.text && <details><summary className="cursor-pointer font-sans">{result.manual ? 'Owner note' : 'Page text'}{result.truncated ? ' · excerpt' : ''}</summary>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap p-3 text-xs">{result.text}</pre></details>}
          </div>;
        })}
        {job.state === 'review' && <p className="text-sm text-ev-ink-2">Cloudflare will load these pages. This uses {Math.ceil(job.urls.length / 8)} of 10 daily batches. {job.connection
          ? 'The requesting agent can read the saved results when the job ends, including pages saved before you stop it.' : 'Only your account can view the results.'}</p>}
        <div className="flex flex-wrap gap-2">
          {['queued', 'running'].includes(job.state) && <button className={appButton('secondary')} disabled={busy}
            onClick={() => void submit('pause', job.id)}>Pause</button>}
          {job.state === 'paused' && <button className={appButton('primary')} disabled={busy}
            onClick={() => void submit('resume', job.id)}>Resume</button>}
          {!active && detail?.id === job.id && <button className={appButton('secondary')} disabled={busy}
            onClick={() => downloadResults(detail)}>Download CSV</button>}
          {!active && detail?.id === job.id && <button className={appButton('secondary')} disabled={busy}
            onClick={() => prepare([['Source', 'Status', 'Excerpt · first 240 characters'],
              ...detail.results.map(r => [r.url, r.failed ? 'Failed' : r.manual ? 'Owner note' : 'Page', (r.text || '').slice(0, 240)])])}>
            Prepare in cloud Calc</button>}
          {!active && job.completed > 0 && <button className={appButton('secondary')} disabled={busy}
            onClick={() => detail?.id === job.id ? setDetail(null) : void loadResult(job.id)}>
            {detail?.id === job.id ? 'Hide results' : 'View results'}
          </button>}
          {job.state === 'review' && <button className={appButton('primary')} disabled={busy} onClick={() => void submit('approve', job.id)}>Run in cloud</button>}
          <button className={appButton('secondary')} disabled={busy} onClick={() => void submit(active ? 'stop' : 'delete', job.id)}>
            {job.state === 'review' ? 'Decline' : active ? 'Stop' : 'Delete results'}
          </button>
        </div>
      </section>;
    })}
  </AppPage>;
}
