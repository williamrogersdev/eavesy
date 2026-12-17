import { categories } from '@/lib/freight';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { appButton, appInput } from '@/components/ui/app-page';
import { officeKeys, officeFiles, validSteps, validDraft, type ComputerView, type OfficeApp, type OwnerCommand, type ResearchSource } from '@/lib/cloud-computer';

const secondary = appButton('secondary', 'sm');
const primary = appButton('primary', 'sm');
type Action = OwnerCommand | { op: 'plan'; source: ResearchSource } | { op: 'propose'; content: string; app: OfficeApp; steps?: string[] } | { op: 'current' };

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
  if (job.app !== 'calc') return <pre dir="ltr" className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-ev-line p-3 text-sm">{job.content}</pre>;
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
  const locked = !!job.workflow?.recoveryId || job.workflow?.phase === 'running' || job.workflow?.phase === 'paused';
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
      setFrame('');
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

  if (locked) return <div className="grid gap-2">
    {frame && <img className="w-full rounded-lg" src={frame} alt="Remote LibreOffice desktop" />}
    <p>{message || 'Watching approved edits. Take over to stop remaining edits and use the desktop yourself.'}</p>
  </div>;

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
      <input disabled={busy || !frame} className={appInput} value={text} maxLength={500} placeholder="Type at the remote cursor" aria-label="Remote text"
        onChange={e => setText(e.currentTarget.value)} />
      <button className={secondary} disabled={busy || !frame || !text}>Type</button>
    </form>
    <div className="flex flex-wrap gap-1">{officeKeys.map(key => <button key={key} className={secondary} disabled={busy || !frame}
      onClick={() => void update({ op: 'key', key })}>{key}</button>)}</div>
    {message && <p role="alert">{message}</p>}
  </div>;
}

function Research({ job }: { job: ComputerView }) {
  const progress = job.research;
  if (!progress) return null;
  const { source, completed, total, failed, rows } = progress;
  const pages = 'urls' in source;
  return <div className="grid min-w-0 gap-2">
    {job.state === 'review' ? <>
      <strong>Review sources before starting</strong>
      {pages ? <>
        <ol className="max-h-60 list-decimal overflow-auto rounded-lg border border-ev-line py-2 pl-9 pr-3">
          {source.urls.map(url => <li key={url} className="break-all py-1 font-mono text-xs">{url}</li>)}
        </ol>
        <p>Cloudflare will read these public pages without scripts or sign-ins. Calc will include the source, time and a short excerpt or failure for each page. This uses {Math.ceil(total / 8)} of 10 daily browser batches.</p>
      </> : <>
        <strong>{source.city}, {source.state} · {categories[source.category]}</strong>
        <p>Send this search to the US FMCSA registry and save up to 50 private carriers with source links. Cargo filings do not confirm purchasing.</p>
      </>}
      <p>Approval uses one of four daily desktop starts. You can close your Mac. Download the sheet within 24 hours.{job.agent && ' The agent receives progress counts only.'}</p>
    </> : <>
      <div role="status" className="flex flex-wrap justify-between gap-2">
        <strong>{pages ? completed + ' of ' + total + ' pages checked' : source.city + ', ' + source.state + ' · FMCSA'}</strong>
        <span>{rows} {pages ? 'excerpts' : 'companies'}{failed ? ' · ' + failed + ' failed' : ''}</span>
      </div>
      {(job.state === 'researching' || job.state === 'paused') && <>
        <progress className="w-full accent-current" aria-label="Research progress" value={completed} max={total} />
        <p className="break-all">{job.state === 'paused' ? 'Paused' : 'Checking'} · {pages ? source.urls[completed] : categories[source.category]}</p>
        <p>{total > 1 && 'Pause takes effect between sources. '}Discard stops future work and removes the results.</p>
      </>}
      {completed < total && job.state !== 'paused' && job.state !== 'researching' &&
        <p role="status">Partial spreadsheet. Research stopped before checking every source.</p>}
      {!!failed && <p role="alert">Some sources were unavailable. Failed checks are labeled in the sheet.</p>}
      {completed === total && !failed && !rows && <p>No matching registrations. The spreadsheet contains the column headers only.</p>}
      {!!completed && <details><summary className="cursor-pointer">Preview collected rows</summary><Draft job={job} /></details>}
    </>}
  </div>;
}

export function CloudComputer({ sheet }: { sheet?: { content: string } | ResearchSource }) {
  const [job, setJob] = useState<ComputerView | null>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [watch, setWatch] = useState(false);
  const [draft, setDraft] = useState('');
  const [app, setApp] = useState<OfficeApp>('writer');
  const [extra, setExtra] = useState('');
  const steps = extra.trim() ? extra.trim().split(/\n[ \t]*\n+/) : undefined;
  const valid = validDraft(app, draft) && (!steps || validSteps(app, draft, steps));
  const phase = job?.workflow?.phase;
  const recoveryId = job?.workflow?.recoveryId;
  const automated = !!recoveryId || phase === 'running' || phase === 'paused';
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
        link.download = 'Eavesy.' + officeFiles[current?.app ?? 'writer'].extension;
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
          setExtra('');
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
    if (job?.recoverUntil) {
      const timer = setTimeout(() => void refresh(), Math.max(1000, job.recoverUntil - 90000 - Date.now() + 1000));
      return () => clearTimeout(timer);
    }
    if (job?.state !== 'starting' && job?.state !== 'ready' && job?.state !== 'researching') return;
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, job.state === 'ready' && !automated ? 15000 : 2500);
    return () => clearInterval(timer);
  }, [job?.state, job?.recoverUntil, automated, refresh]);
  useEffect(() => {
    if (job?.id && window.location.hash === '#computer-' + job.id) section.current?.scrollIntoView();
  }, [job?.id]);
  const importSheet = useEffectEvent((input: { content: string } | ResearchSource) => {
    section.current?.scrollIntoView();
    if (job) { setError('Download and discard the current document before preparing another.'); return; }
    if (editing && (draft || extra)) { setError('Finish your current draft before preparing another.'); return; }
    if (!('content' in input)) { void run({ op: 'plan', source: input }); return; }
    setApp('calc');
    setDraft(input.content);
    setEditing(true);
  });
  useEffect(() => { if (sheet) importSheet(sheet); }, [sheet]);

  return <section ref={section} id={'computer-' + (job?.id || 'new')} className="grid min-w-0 gap-3 rounded-2xl border border-ev-line p-5 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-semibold">Cloud computer</h2>
      <button className={secondary} disabled={busy} onClick={() => { setError(''); void refresh(); }}>Refresh desktop</button>
    </div>
    {job === null && <>
      <p>Prepare a presentation, spreadsheet or document on a separate Linux desktop. You can close your Mac while LibreOffice works.</p>
      {!editing ? <div><button className={secondary} onClick={() => setEditing(true)}>New document</button></div> : <>
        <label>Application<select value={app} onChange={e => setApp(e.target.value as OfficeApp)} className={appInput}>
          <option value="writer">Writer · document</option><option value="calc">Calc · spreadsheet</option><option value="impress">Impress · presentation</option>
        </select></label>
        <label>{app === 'calc' ? 'Paste cells with a header row and tabs between columns' : app === 'impress' ? 'Opening slide · title and up to four lines' : 'Document text'}
          <textarea className={appInput} rows={6} value={draft} onChange={e => setDraft(e.target.value)} /></label>
        <label>Optional edits · one {officeFiles[app].unit.toLowerCase()} per block, separated by a blank line
          <textarea className={appInput} rows={4} value={extra} onChange={e => setExtra(e.target.value)}
            placeholder={app === 'calc' ? 'One row per block, with tabs between columns' : 'Title on the first line, then body text'} />
        </label>
        <p>Up to 24 edits. {app === 'impress' && 'Each slide takes a title of up to 44 characters and up to four lines of 72 characters each. '}Use approved content only. Drafts are stored for up to one hour.</p>
        {!valid && <p role="alert">Check the format and size. Use up to 60 KB total. Calc supports 200 rows and 24 columns.</p>}
        <div><button className={primary} disabled={busy || !valid} onClick={() => void run({ op: 'propose', app, content: draft, steps })}>Review document</button></div>
      </>}
    </>}
    {job && <>
      <strong>{job.agent ? 'Agent request' : 'Your document'} · {officeFiles[job.app].label} · {job.id.slice(0, 8)}</strong>
      <div role="status">
        {!job.research && !job.workflow && job.state === 'review' && 'Review the entire draft before starting.'}
        {job.state === 'starting' && 'Starting LibreOffice. You can leave this page.'}
        {job.state === 'ready' && 'Desktop live until ' + new Date(job.until).toLocaleTimeString() + '. Save before leaving.'}
        {job.state === 'sleeping' && 'Desktop asleep. Reopen from the last saved copy.'}
        {job.state === 'failed' && 'Desktop stopped before the document was saved. Your draft is still available.'}
        {!!job.saved && ' Saved ' + new Date(job.saved).toLocaleTimeString() + '.'}
      </div>
      {job.recoverUntil && <p>The desktop disconnected. Recover the last saved copy once without using another start.
        The session still ends at {new Date(job.recoverUntil).toLocaleTimeString()}. Check for missing edits before continuing.</p>}
      {job.research && <Research job={job} />}
      {job.state === 'review' && <>
        {!job.research && <>
          <Draft job={job} />
          <p>Cloudflare runs an offline desktop for up to 20 minutes. Saved files expire 24 hours after approval. Agents only receive status. Four starts per day, including reopens.</p>
        </>}
      </>}
      {job.workflow && <div className="grid min-w-0 gap-2">
        <strong role="status">{phase === 'pending' ? `Review all ${job.workflow.steps.length} edits before starting` :
          `${job.workflow.completed} of ${job.workflow.steps.length} edits saved · ${phase}`}</strong>
        {phase === 'interrupted' && <p role="alert">Edit {job.workflow.completed + 1} was interrupted. {recoveryId
          ? job.state === 'ready'
            ? 'Check the restored file in Watch edits. Continue to retry this edit and finish the sequence, or take over to work manually.'
            : 'Open the last saved copy to review it. Edits stay stopped until you choose to continue.'
          : 'Check the saved copy before continuing manually.'}</p>}
        {automated && <progress aria-label="Saved edits" className="w-full" value={job.workflow.completed} max={job.workflow.steps.length} />}
        <ol aria-label="Planned edits" className="max-h-72 overflow-auto rounded-lg border border-ev-line">
          {job.workflow.steps.map((step, i) => <li key={i} className="border-b border-ev-line p-3 last:border-0">
            <strong>{officeFiles[job.app].unit} {i + 1 + (job.app === 'impress' ? 1 : job.app === 'calc' ? job.content.split('\n').length : 0)}
              {i < (job.workflow?.completed ?? 0) ? ' · Saved' : (phase === 'running' || recoveryId) && i === job.workflow?.completed ? ' · Next' : ''}</strong>
            <pre className="whitespace-pre-wrap break-words text-xs">{step}</pre>
          </li>)}
        </ol>
        {job.state === 'review' && <p>Approval runs these edits in order, even if you close your Mac. Pause between edits or take over to stop the sequence.</p>}
      </div>}
      {job.state !== 'review' && job.state !== 'researching' && job.state !== 'paused' && <p>Expires {new Date(job.expires).toLocaleString()}. Eavesy tries to save the original document every minute. Other windows and unsaved edits are temporary.</p>}
      {job.state === 'ready' && watch && <Viewer job={job} refresh={refresh} />}
      <div className="flex flex-wrap gap-2">
        {job.state === 'review' && job.research && <button disabled={busy} className={primary}
          onClick={() => void run({ op: 'research' }, job)}>Run research and build spreadsheet</button>}
        {job.state === 'researching' && (job.research?.total ?? 0) > 1 && <button disabled={busy} className={secondary}
          onClick={() => void run({ op: 'pause' }, job)}>Pause research</button>}
        {job.state === 'paused' && <button disabled={busy} className={primary}
          onClick={() => void run({ op: 'resume' }, job)}>Resume research</button>}
        {job.recoverUntil && <button className={primary} disabled={busy}
          onClick={() => void run({ op: 'recover' }, job)}>Recover saved desktop</button>}
        {job.state === 'review' && job.workflow && <button disabled={busy} className={primary}
          onClick={() => void run({ op: 'run' }, job)}>Run approved edits</button>}
        {job.state === 'ready' && automated && <>
          {recoveryId ? <button className={primary} disabled={busy} onClick={() => void run({ op: 'continue', recoveryId }, job)}>
            Continue from edit {(job.workflow?.completed ?? 0) + 1}</button>
            : <button className={secondary} disabled={busy} onClick={() => void run({ op: phase === 'running' ? 'pause' : 'resume' }, job)}>
              {phase === 'running' ? 'Pause edits' : 'Resume edits'}</button>}
          <button className={secondary} disabled={busy} onClick={() => void run({ op: 'takeover' }, job)}>Stop edits and take over</button>
        </>}
        {!job.recoverUntil && ((job.state === 'review' && !job.research && !job.workflow) || job.state === 'sleeping' || job.state === 'failed') && <button disabled={busy} className={primary}
          onClick={() => void run({ op: 'start' }, job)}>{job.saved ? 'Reopen saved document' : 'Start cloud computer'}</button>}
        {job.state === 'ready' && <>
          <button className={primary} onClick={() => setWatch(!watch)}>{watch ? 'Hide desktop' : automated ? 'Watch edits' : 'Watch and control'}</button>
          {!automated && <button disabled={busy} className={secondary} onClick={() => void run({ op: 'save' }, job)}>Save now</button>}
        </>}
        {((job.state === 'ready' && !automated) || job.state === 'starting') && <button disabled={busy} className={secondary}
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
