import { useEffect, useRef, useState } from 'react';
import { appButton, appInput } from '@/components/ui/app-page';
import type { BrowserJob } from '@/server/browser-jobs';

export function BrowserHandoff({ job, refresh }: { job: BrowserJob; refresh: () => Promise<void> }) {
  const request = useRef<AbortController | null>(null);
  const [opening, setOpening] = useState(false);
  const [saving, setSaving] = useState(false);
  const [link, setLink] = useState('');
  const [note, setNote] = useState('');
  const [message, setMessage] = useState('');
  const page = { id: job.id, url: job.urls[job.completed], index: job.completed };
  useEffect(() => () => { request.current?.abort(); }, []);

  async function open() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setOpening(true);
    setMessage('Starting a private cloud tab…');
    let opened = false;
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 35000);
    try {
      const response = await fetch('/api/browser-jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ action: 'live', ...page }),
      });
      if (!response.ok || !response.body) {
        const failure = await response.json().catch(() => null) as { error?: string } | null;
        setMessage(failure?.error || 'Could not open a tab. Refresh the job list.');
        return;
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        buffer += part.value;
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const event = JSON.parse(line) as { link?: unknown };
          if (typeof event.link === 'string' && new URL(event.link).origin === 'https://live.browser.run') {
            window.clearTimeout(timeout);
            opened = true;
            setLink(event.link);
            setMessage('Open within one minute. The tab closes after two minutes. Keep this page open.');
          }
        }
      }
      setMessage(opened ? 'Live tab ended. Save a note or resume to retry this page.' : 'Live view unavailable. The job is still paused.');
    } catch {
      setMessage(timedOut ? 'Tab startup timed out. Resume the job or save a note.' : controller.signal.aborted ? 'Disconnected from live view.' : 'Live view interrupted. Refresh to check this job.');
    } finally {
      window.clearTimeout(timeout);
      controller.abort();
      request.current = null;
      setLink('');
      setOpening(false);
    }
  }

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
    <p>Open a fresh interactive tab on this host with scripts enabled. Use only public information. Avoid sign-ins, purchases and private details. Five starts per day.</p>
    <div className="flex flex-wrap gap-2">
      {!opening && <button className={appButton('secondary', 'sm')} disabled={saving} onClick={() => void open()}>Start live tab</button>}
      {link && <button className={appButton('primary', 'sm')} onClick={() => window.open(link, '_blank', 'noopener,noreferrer')}>Take over in Cloudflare</button>}
      {opening && <button className={appButton('secondary', 'sm')} onClick={() => request.current?.abort()}>Disconnect</button>}
    </div>
    <p role="status">{message}</p>
    <label>Replace this page’s automatic excerpt with your note
      <textarea className={appInput} rows={3} maxLength={4000} value={note} disabled={saving} onChange={(e) => setNote(e.target.value)} />
    </label>
    <p>{job.connection ? <>The requesting agent <bdi>{job.connection}</bdi> can read this note when the job ends, including after Stop.</> : 'Your note goes into the results and CSV.'} Saving skips this page. {page.index + 1 === job.urls.length ? 'This finishes the job.' : 'Choose Resume to continue.'}</p>
    <div><button className={appButton('secondary', 'sm')} disabled={!note.trim() || saving} onClick={() => void save()}>{job.connection ? 'Save and share note' : 'Save note'}</button></div>
  </div>;
}
