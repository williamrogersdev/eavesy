import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { appButton, appInput } from '@/components/ui/app-page';
import type { BrowserJob } from '@/server/browser-jobs';

export function BrowserHandoff({ job, refresh }: { job: BrowserJob; refresh: () => Promise<void> }) {
  const request = useRef<AbortController | null>(null);
  const [opening, setOpening] = useState(false);
  const [saving, setSaving] = useState(false);
  const [link, setLink] = useState('');
  const [note, setNote] = useState('');
  const [message, setMessage] = useState('');
  const [until, setUntil] = useState(0);
  const [ready, setReady] = useState(false);
  const url = job.urls[job.completed];
  const page = useMemo(() => ({ id: job.id, url, index: job.completed }), [job.id, url, job.completed]);

  const manage = useCallback(async (operation: 'status' | 'open' | 'return' | 'close') => {
    if (request.current && operation === 'status') return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const silent = operation === 'status';
    if (!silent) {
      setOpening(true);
      setLink('');
      setMessage(operation === 'close' ? 'Closing…' : 'Connecting to the cloud tab…');
    }
    const timeout = window.setTimeout(() => controller.abort(), 40000);
    try {
      const response = await fetch('/api/browser-jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ action: 'tab', operation, ...page }),
      });
      const result = await response.json<{ error?: string; until?: number; link?: string; starting?: boolean }>();
      if (request.current !== controller) return;
      if (!response.ok || typeof result.until !== 'number') {
        if (silent) return;
        setMessage(result.error || 'Check the job before trying again.');
        setLink('');
        return;
      }
      setUntil(result.until);
      if (!result.until) {
        setLink('');
        setMessage(operation === 'close' ? 'Tab closed. This job is still paused.' : '');
      } else if (result.link && new URL(result.link).origin === 'https://live.browser.run') {
        setLink(result.link);
        setMessage('Open the viewer within one minute. Close the viewer to leave the tab running.');
      } else if (result.starting) setMessage('Starting your tab…');
    } catch {
      if (!silent && request.current === controller) setMessage('Connection interrupted. Check the tab before trying again.');
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) {
        request.current = null;
        setReady(true);
        setOpening(false);
      }
    }
  }, [page]);

  useEffect(() => {
    void manage('status');
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [manage]);

  useEffect(() => {
    const check = () => { if (!document.hidden) void manage('status'); };
    const interval = until ? window.setInterval(check, 12000) : undefined;
    document.addEventListener('visibilitychange', check);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.clearInterval(interval);
    };
  }, [manage, until]);

  useEffect(() => {
    if (!link) return;
    const timer = window.setTimeout(() => {
      setLink('');
      setMessage('Get a new viewer link to return to the same tab.');
    }, 55000);
    return () => window.clearTimeout(timer);
  }, [link]);

  async function save() {
    setSaving(true);
    try {
      const response = await fetch('/api/browser-jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'note', ...page, text: note }),
      });
      if (!response.ok) throw new Error();
      request.current?.abort();
      await refresh();
    } catch { setMessage('Check the job status before retrying.'); }
    finally { setSaving(false); }
  }

  return <div className="grid gap-2 rounded-xl border border-ev-line p-4 text-sm">
    <strong className="break-all">Review page {page.index + 1} · {page.url}</strong>
    <p>Review public information on this site with scripts enabled. Avoid sign-ins, purchases and private details. Up to five new tabs per day.</p>
    {until > 0 && <p className="font-semibold">Tab open until {new Date(until).toLocaleTimeString()}. You can leave and come back. Done ends the tab.</p>}
    <div className="flex flex-wrap gap-2">
      {!link && <button className={appButton('secondary', 'sm')} disabled={!ready || opening || saving}
        onClick={() => void manage(until ? 'return' : 'open')}>{until ? 'Return to live tab' : 'Start 10-minute tab'}</button>}
      {link && <button className={appButton('primary', 'sm')} onClick={() => {
        window.open(link, '_blank', 'noopener,noreferrer');
        setLink('');
        setMessage('Return here to reopen the viewer or end the tab.');
      }}>Take over in Cloudflare</button>}
      {until > 0 && <button className={appButton('secondary', 'sm')} disabled={opening || saving} onClick={() => void manage('close')}>End tab</button>}
    </div>
    <p role="status">{message}</p>
    <label>Replace this page’s automatic excerpt with your note
      <textarea className={appInput} rows={3} maxLength={4000} value={note} disabled={saving} onChange={(e) => setNote(e.target.value)} />
    </label>
    <p>{job.connection ? <>The requesting agent <bdi>{job.connection}</bdi> can read this note when the job ends, including after Stop.</> : 'Your note goes into the results and CSV.'} Saving skips this page. {page.index + 1 === job.urls.length ? 'This finishes the job.' : 'Choose Resume to continue.'}</p>
    <div><button className={appButton('secondary', 'sm')} disabled={!note.trim() || saving || opening} onClick={() => void save()}>{job.connection ? 'Save and share note' : 'Save note'}</button></div>
  </div>;
}
