import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { appButton, appInput } from '@/components/ui/app-page';
import { officeKeys, validDraft, type ComputerView, type OfficeApp, type OwnerCommand } from '@/lib/cloud-computer';

const secondary = appButton('secondary', 'sm');
const primary = appButton('primary', 'sm');
type Action = OwnerCommand | { op: 'propose'; content: string; app: OfficeApp } | { op: 'current' };

async function send(command: Action, id?: string) {
  const response = await fetch('/api/computer', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...command, id }),
  });
  if (!response.ok) {
    const detail = await response.json<{ error?: string }>().catch(() => null);
    throw new Error(detail?.error || 'Desktop unavailable. Refresh before trying again.');
  }
  return response;
}

function Draft({ job }: { job: ComputerView }) {
  if (!job.content) return <p>Blank document</p>;
  if (job.app === 'writer') return <pre dir="ltr" className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-ev-line p-3 text-sm">{job.content}</pre>;
  const [header, ...rows] = job.content.split('\n').map(line => line.split('\t'));
  const width = Math.max(header.length, ...rows.map(row => row.length));
  return <div className="max-h-72 overflow-auto rounded-lg border border-ev-line" tabIndex={0} aria-label="Review all cells" role="region">
    <table className="w-full text-left text-xs" aria-label="Spreadsheet preview">
      <thead className="sticky top-0 bg-ev-well"><tr>
        {Array.from({ length: width }, (_, index) => <th className="min-w-24 border-b border-ev-line px-3 py-2" scope="col" key={index}>
          <bdi>{header[index] || ''}</bdi>
        </th>)}
      </tr></thead>
      <tbody>{rows.map((row, index) => <tr key={index} className="border-b border-ev-line last:border-0">
        {row.map((cell, column) => <td key={column} className="max-w-72 min-w-28 whitespace-pre-wrap break-words px-3 py-2 align-top"><bdi>{cell}</bdi></td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

function Viewer({ job, refresh }: { job: ComputerView; refresh: () => Promise<void> }) {
  const [frame, setFrame] = useState('');
  const [message, setMessage] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const pending = useRef(false);
  const update = useCallback(async (action: OwnerCommand) => {
    const watch = action.op === 'frame';
    if (pending.current) return;
    if (!watch) {
      pending.current = true;
      setBusy(true);
    }
    const number = ++sequence.current;
    try {
      const response = await send(action, job.id);
      const blob = await response.blob();
      if (number !== sequence.current) return;
      setFrame(URL.createObjectURL(blob));
      setMessage('');
      if (action.op === 'type') setText('');
    } catch (e) {
      if (number !== sequence.current) return;
      setMessage(e instanceof Error ? e.message : 'Check the screen before repeating an input.');
      await refresh();
    } finally {
      if (!watch) {
        pending.current = false;
        setBusy(false);
      }
    }
  }, [job.id, refresh]);

  useEffect(() => () => { if (frame) URL.revokeObjectURL(frame); }, [frame]);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!document.hidden) await update({ op: 'frame' });
      if (!stopped) timer = setTimeout(() => void poll(), 2000);
    }
    void poll();
    const invalidate = () => { sequence.current++; };
    return () => { stopped = true; invalidate(); clearTimeout(timer); };
  }, [update]);

  return <div className="grid min-w-0 gap-3">
    <p className="text-sm">Click inside the desktop to focus an item. Send a line of text or use the keys below. Press Return to finish a cell before saving.</p>
    {frame ? <button type="button" disabled={busy} className="block w-full cursor-crosshair overflow-hidden rounded-lg border border-ev-line"
      aria-label="Click the cloud desktop" onClick={e => {
        if (!e.detail) return;
        const box = e.currentTarget.querySelector('img')!.getBoundingClientRect();
        const x = Math.floor((e.clientX - box.left) * 1280 / box.width);
        const y = Math.floor((e.clientY - box.top) * 800 / box.height);
        void update({ op: 'click', x, y });
      }}><img className="block w-full" src={frame} alt="Remote LibreOffice desktop" /></button> : <p>Connecting to desktop…</p>}
    <form className="flex gap-2" onSubmit={e => { e.preventDefault(); if (text) void update({ op: 'type', text }); }}>
      <input disabled={busy} className={appInput} value={text} maxLength={500} placeholder="Type at the remote cursor" aria-label="Remote text"
        onChange={e => setText(e.currentTarget.value)} />
      <button className={secondary} disabled={busy || !text}>Type</button>
    </form>
    <div className="flex flex-wrap gap-1">{officeKeys.map(key => <button key={key} className={secondary} disabled={busy}
      onClick={() => void update({ op: 'key', key })}>{key}</button>)}</div>
    {message && <p role="alert">{message}</p>}
  </div>;
}

export function CloudComputer({ sheet }: { sheet?: { content: string } }) {
  const [job, setJob] = useState<ComputerView | null>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [watch, setWatch] = useState(false);
  const [draft, setDraft] = useState('');
  const [app, setApp] = useState<OfficeApp>('writer');
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState<string>();
  const section = useRef<HTMLElement>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const run = useCallback(async (action: Action, current?: ComputerView) => {
    if (inFlight.current) return;
    const request = ++generation.current;
    const quiet = action.op === 'current';
    if (!quiet) {
      inFlight.current = true;
      setBusy(true);
    }
    try {
      const response = await send(action, current?.id);
      if (action.op === 'download') {
        const link = document.createElement('a');
        link.download = current?.app === 'calc' ? 'Eavesy.ods' : 'Eavesy.odt';
        link.href = URL.createObjectURL(await response.blob());
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      } else {
        const next = await response.json<ComputerView | null>();
        if (request !== generation.current) return;
        setJob(next);
        if (next?.state !== 'ready') setWatch(false);
        if (!quiet) {
          setEditing(false);
          setDraft('');
          setDeleting(undefined);
        }
      }
      if (!quiet) setError('');
    } catch (e) {
      if (request === generation.current) setError(e instanceof Error ? e.message : 'Refresh the desktop.');
    } finally {
      if (!quiet) { inFlight.current = false; setBusy(false); }
    }
  }, []);
  const refresh = useCallback(() => run({ op: 'current' }), [run]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (job?.state !== 'starting' && job?.state !== 'ready') return;
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, job.state === 'starting' ? 3000 : 15000);
    return () => clearInterval(timer);
  }, [job?.state, refresh]);
  useEffect(() => {
    if (job?.id && window.location.hash === '#computer-' + job.id) section.current?.scrollIntoView();
  }, [job?.id]);
  const importSheet = useEffectEvent((content: string) => {
    section.current?.scrollIntoView();
    if (job) { setError('Download and discard the current document before preparing another.'); return; }
    setApp('calc');
    setDraft(content);
    setEditing(true);
  });
  useEffect(() => { if (sheet) importSheet(sheet.content); }, [sheet]);

  return <section ref={section} id={'computer-' + (job?.id || 'new')} className="grid min-w-0 gap-3 rounded-2xl border border-ev-line p-5 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-semibold">Cloud computer</h2>
      <button className={secondary} disabled={busy} onClick={() => { setError(''); void refresh(); }}>Refresh desktop</button>
    </div>
    {job === null && <>
      <p>Prepare a spreadsheet or document on a separate Linux desktop. You can close your Mac while LibreOffice works.</p>
      {!editing ? <div><button className={secondary} onClick={() => setEditing(true)}>New document</button></div> : <>
        <label>Application<select value={app} onChange={e => setApp(e.target.value as OfficeApp)} className={appInput}>
          <option value="writer">Writer · document</option><option value="calc">Calc · spreadsheet</option>
        </select></label>
        <label>{app === 'calc' ? 'Paste cells with a header row and tabs between columns' : 'Document text'}
          <textarea className={appInput} rows={6} value={draft} onChange={e => setDraft(e.target.value)} /></label>
        <p>Use approved content only. Drafts are stored for up to one hour.</p>
        {!validDraft(app, draft) && <p role="alert">Use plain text up to 60 KB. Calc supports 200 rows and 24 columns.</p>}
        <div><button className={primary} disabled={busy || !validDraft(app, draft)} onClick={() => void run({ op: 'propose', app, content: draft })}>Review document</button></div>
      </>}
    </>}
    {job && <>
      <strong>{job.agent ? 'Agent request' : 'Your document'} · {job.app === 'calc' ? 'Calc' : 'Writer'} · {job.id.slice(0, 8)}</strong>
      <div role="status">
        {job.state === 'review' && 'Review the entire draft before starting.'}
        {job.state === 'starting' && 'Starting LibreOffice. You can leave this page.'}
        {job.state === 'ready' && 'Desktop live until ' + new Date(job.until).toLocaleTimeString() + '. Save before leaving.'}
        {job.state === 'sleeping' && 'Desktop asleep. Reopen from the last saved copy.'}
        {job.state === 'failed' && 'Desktop stopped before the document was saved. Your draft is still available.'}
        {!!job.saved && ' Saved ' + new Date(job.saved).toLocaleTimeString() + '.'}
      </div>
      {job.state === 'review' && <>
        <Draft job={job} />
        <p>Cloudflare runs an offline desktop for up to 20 minutes. Saved files expire 24 hours after approval. Agents only receive status. Four starts per day, including reopens.</p>
      </>}
      {job.state !== 'review' && <p>Expires {new Date(job.expires).toLocaleString()}. Eavesy tries to save the original document every minute. Other windows and unsaved edits are temporary.</p>}
      {job.state === 'ready' && watch && <Viewer job={job} refresh={refresh} />}
      <div className="flex flex-wrap gap-2">
        {['review','sleeping','failed'].includes(job.state) && <button disabled={busy} className={primary}
          onClick={() => void run({ op: 'start' }, job)}>{job.saved ? 'Reopen saved document' : 'Start cloud computer'}</button>}
        {job.state === 'ready' && <>
          <button className={primary} onClick={() => setWatch(!watch)}>{watch ? 'Hide desktop' : 'Watch and control'}</button>
          <button disabled={busy} className={secondary} onClick={() => void run({ op: 'save' }, job)}>Save now</button>
        </>}
        {(job.state === 'ready' || job.state === 'starting') && <button disabled={busy} className={secondary}
          onClick={() => void run({ op: 'sleep' }, job)}>{job.state === 'ready' ? 'Save and sleep' : 'Stop starting'}</button>}
        {!!job.saved && <button disabled={busy} className={secondary} onClick={() => void run({ op: 'download' }, job)}>Download saved copy</button>}
        {deleting !== job.id ? <button className={secondary} onClick={() => setDeleting(job.id)}>{job.state === 'review' ? 'Decline' : 'Discard'}</button> :
          <><button className={secondary} onClick={() => setDeleting(undefined)}>Keep</button>
            <button disabled={busy} className={secondary} onClick={() => void run({ op: 'discard' }, job)}>Delete desktop and file</button></>}
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
