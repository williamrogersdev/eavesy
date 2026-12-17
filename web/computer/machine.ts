import type { BrowserRun } from '@cloudflare/workers-types';
import { beginResearch, researchHeader, researchRows, researchSource, unreadable } from '../src/server/research-sheet';
import { officeFiles, validSteps, validDraft, type ComputerRequest, type ComputerView, type Control } from '../src/lib/cloud-computer';

type Job = ComputerView & { applying?: boolean; connection: string | null; parts: number; startBy: number; reading?: boolean; recovered?: boolean };
const minute = 60_000;
const day = 1440 * minute;
const unavailable = () => Response.json({ error: 'Refresh the cloud computer and try again.' }, { status: 409 });
const error = (message: string) => Response.json({ error: message }, { status: 400 });
const part = (index: number) => 'file-' + index;
const snapshotLimit = 1024 * 1024;

function view(job?: Job) {
  if (!job) return Response.json(null);
  const { id, app, content, agent, state, until, expires, saved } = job;
  return Response.json({ id, app, content, agent, state, until, expires, saved, recoverUntil: job.recoverUntil, research: job.research, workflow: job.workflow });
}

function progressView(job: Job, tray = false) {
  const progress = job.research;
  return Response.json({
    id: job.id, state: job.state, saved: !!job.saved,
    ...(tray && { kind: progress ? ('urls' in progress.source ? 'pages' : progress.source.category) : job.app }),
    ...(job.workflow && { phase: job.workflow.phase, completed: job.workflow.completed, total: job.workflow.steps.length }),
    ...(progress && { completed: progress.completed, total: progress.total, failed: progress.failed, rows: progress.rows }),
  });
}

export class ComputerController {
  constructor(private store: DurableObjectStorage, private host: Container, private browser?: BrowserRun) {}

  // Cloudflare can stop a container between alarms when the owner leaves.
  // Allow two missed minute ticks. The original job deadline and the process
  // watchdog still apply, regardless of how often the desktop is viewed.
  async keepUntilCheckpoint() {
    if (this.host.running) await this.host.setInactivityTimeout(3 * minute);
  }

  private async clear() {
    if (this.host.running) await this.host.destroy();
    await this.store.deleteAll();
    await this.store.deleteAlarm();
  }

  private async commit(job: Job, bytes?: ArrayBuffer) {
    const changes: Record<string, Job | ArrayBuffer> = {};
    const oldParts = job.parts;
    if (bytes) {
      if (bytes.byteLength > snapshotLimit || bytes.byteLength < 4) throw new Error('Invalid document size');
      const size = 96 * 1024;
      job.parts = Math.ceil(bytes.byteLength / size);
      for (let i = 0; i < job.parts; i++) changes[part(i)] = bytes.slice(i * size, (i + 1) * size);
      job.saved = Date.now();
    }
    // Store the document and its metadata in a single atomic multi-key put.
    changes.job = job;
    const next = job.state === 'researching' ? Date.now() + (job.reading ? 45000 : 1000) :
      job.state === 'starting' ? Date.now() + 1000 :
      job.state === 'ready' ? Math.min(job.until, Date.now() +
        (job.workflow?.phase === 'running' ? (job.applying ? 25000 : 2000) : minute)) : job.expires;
    await this.store.setAlarm(Math.min(next, job.expires));
    await this.store.put(changes);
    for (let i = job.parts; i < oldParts; i++) await this.store.delete(part(i));
  }

  private async read(job: Job) {
    const keys = Array.from({ length: job.parts }, (_, i) => part(i));
    const files = await this.store.get<ArrayBuffer>(keys);
    const parts = keys.map(key => files.get(key));
    if (!parts.length || parts.some(p => !p)) throw new Error('Missing document');
    return new Blob(parts as ArrayBuffer[]).arrayBuffer();
  }

  private async remote(job: Job, input: Control | { op: 'append'; text: string; row: number } | { op: 'prepare'; app: string; content: string; restore?: string }) {
    if (!this.host.running || Date.now() >= job.until) throw new Error('Desktop not running');
    const response = await this.host.getTcpPort(8080).fetch('http://desktop/', {
      method: 'POST', body: JSON.stringify({ ...input, id: job.id }), signal: AbortSignal.timeout(15000),
    });
    if (response.status === 409 && job.state === 'ready') {
      await this.suspend(job, true);
      throw new Error('The desktop lost its document.');
    }
    if (!response.ok) throw new Error('Desktop unavailable');
    return response.arrayBuffer();
  }

  private async suspend(job: Job, lost = false) {
    if (this.host.running) await this.host.destroy();
    // Permit a single owner-initiated checkpoint restore within the original
    // time window. Never replay an input or restart from a status request.
    job.recoverUntil = lost && !job.recovered && job.saved && job.until > Date.now() + 90000
      ? job.until : undefined;
    if (job.workflow?.phase === 'running') {
      job.workflow.phase = job.applying ? 'interrupted' : 'paused';
    }
    // Only a discarded process with an intact pre-edit file may offer a
    // retry. Older interrupted jobs may already have manual changes.
    if (job.workflow?.phase === 'interrupted' && job.saved && (job.applying || job.workflow.recoveryId)) {
      job.workflow.recoveryId = crypto.randomUUID();
    }
    job.applying = false;
    job.state = job.saved ? 'sleeping' : 'failed';
    job.until = 0;
    await this.commit(job);
  }

  private async current() {
    const job = await this.store.get<Job>('job');
    if (!job) return;
    if (job.expires <= Date.now()) { await this.clear(); return; }
    if ((job.state === 'ready' && !this.host.running) || (job.until && job.until <= Date.now())) {
      await this.suspend(job, job.state === 'ready');
    }
    if (job.recoverUntil && job.recoverUntil <= Date.now() + 90000) job.recoverUntil = undefined;
    return job;
  }

  private launch(job: Job) {
    const now = Date.now();
    job.state = 'starting';
    job.recovered = false;
    job.recoverUntil = undefined;
    job.startBy = now + 90_000;
    job.until = Math.min(job.expires, now + 20 * minute);
  }

  private async collect(job: Job) {
    const progress = job.research!;
    // Claim one source before external I/O. After an interrupted request we
    // record an uncertain result instead of automatically repeating a read.
    let rows: string[];
    const interrupted = job.reading;
    if (!interrupted) {
      job.reading = true;
      await this.commit(job);
    }
    try {
      if (interrupted) throw new Error('Interrupted');
      rows = await researchRows(progress, this.browser);
      progress.rows += rows.length;
    } catch {
      rows = [unreadable(progress)];
      progress.failed++;
    }
    job.reading = false;
    progress.completed++;
    if (rows.length) job.content += '\n' + rows.join('\n');
    if (job.expires <= Date.now()) return this.clear();
    if (progress.completed >= progress.total) {
      if (!validDraft('calc', job.content)) throw new Error('Research result exceeds desktop limits');
      this.launch(job);
    }
    await this.commit(job);
  }

  // Persist the claim before editing. A lost reply leaves the last good
  // checkpoint intact. Never guess whether a native edit was committed.
  private async append(job: Job) {
    const plan = job.workflow!;
    if (job.applying) return this.suspend(job, true);
    job.applying = true;
    await this.commit(job);
    let bytes: ArrayBuffer;
    try {
      bytes = await this.remote(job, {
        op: 'append', text: plan.steps[plan.completed], row: job.content.split('\n').length + plan.completed,
      });
      if (bytes.byteLength > snapshotLimit || bytes.byteLength < 4) throw new Error('Invalid checkpoint');
    } catch {
      if (job.applying) await this.suspend(job, true);
      return;
    }
    job.applying = false;
    plan.completed++;
    if (plan.completed === plan.steps.length) plan.phase = 'complete';
    await this.commit(job, bytes);
  }

  async alarm() {
    const job = await this.current();
    if (!job) return;
    if (job.state === 'researching') return this.collect(job);
    if (job.state === 'starting') {
      if (Date.now() >= job.startBy) return this.suspend(job);
      // Set the watchdog before touching the container. A cold start can
      // require several alarm deliveries before the office process is ready.
      await this.store.setAlarm(Math.min(job.startBy, Date.now() + 3000));
      let file: ArrayBuffer;
      try {
        if (!this.host.running) this.host.start({ enableInternet: false });
        await this.keepUntilCheckpoint();
        let restore: string | undefined;
        if (job.saved) {
          const bytes = new Uint8Array(await this.read(job));
          let text = '';
          for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
          restore = btoa(text);
        }
        file = await this.remote(job, { op: 'prepare', app: job.app, content: job.content, restore });
      } catch { return; }
      job.state = 'ready';
      if (job.workflow?.phase === 'pending') job.workflow.phase = 'running';
      await this.commit(job, file);
    } else if (job.state === 'ready') {
      if (job.workflow?.phase === 'running') return this.append(job);
      await this.store.setAlarm(Math.min(job.until, Date.now() + minute));
      try { await this.commit(job, await this.remote(job, { op: 'save' })); }
      catch { /* Keep the previous checkpoint and retry at the next alarm. */ }
    } else await this.store.setAlarm(job.expires);
  }

  async handle(input: ComputerRequest): Promise<Response> {
    if (input.op === 'purge') { await this.clear(); return Response.json(null); }
    const job = await this.current();
    if (input.op === 'current') return view(job);
    if (input.op === 'tray') {
      // Only the Mac pairing that queued this job may see or steer it.
      // Never return sources, content or the owner's full view to the tray.
      if (!job || !job.connection || job.connection !== input.connection || !input.connection.startsWith('assistant-')) {
        return input.control ? unavailable() : new Response(null, { status: 204 });
      }
      if (!input.control) return progressView(job, true);
      const { id, action } = input.control;
      if (id !== job.id) return unavailable();
      const plan = job.workflow;
      if (job.research && !job.reading) {
        if (action === 'pauseResearch' && job.state === 'researching') job.state = 'paused';
        else if (action === 'resumeResearch' && job.state === 'paused') job.state = 'researching';
        else if (action === 'finishResearch' && (job.state === 'paused' || job.state === 'researching') &&
                 job.research.completed > 0 && job.research.completed < job.research.total && validDraft('calc', job.content)) {
          // Already approved for Calc. Keep the original counts so a partial
          // sheet can never appear to cover all of the requested pages.
          this.launch(job);
        } else return unavailable();
      } else if (job.state === 'ready' && plan && !job.applying) {
        if (action === 'pauseEdits' && plan.phase === 'running') plan.phase = 'paused';
        else if (action === 'resumeEdits' && plan.phase === 'paused') plan.phase = 'running';
        else if (action === 'stopEdits' && (plan.phase === 'running' || plan.phase === 'paused')) plan.phase = 'stopped';
        else return unavailable();
      } else return unavailable();
      await this.commit(job);
      return progressView(job, true);
    }
    if (input.op === 'propose' || input.op === 'plan') {
      if (job) return error('Finish or discard the existing cloud document first.');
      let research;
      if (input.op === 'plan') {
        try { research = beginResearch(researchSource(input.source)); }
        catch { return error('Choose public HTTPS pages or a US city, state and cargo group.'); }
      }
      const app = input.op === 'plan' ? 'calc' : input.app;
      const content = input.op === 'plan' ? researchHeader(input.source) : input.content;
      if (!validDraft(app, content)) return error('Check the document size and format.');
      const steps = input.op === 'propose' ? input.steps : undefined;
      if (steps !== undefined && !validSteps(app, content, steps)) return error('Check the proposed edits.');
      const draft: Job = { id: crypto.randomUUID(), content, app, research,
        workflow: steps && { steps, completed: 0, phase: 'pending' }, agent: !!input.connection,
        connection: input.connection, state: 'review', expires: Date.now() + 60 * minute, saved: 0, until: 0, parts: 0, startBy: 0 };
      await this.commit(draft);
      return input.connection ? Response.json({ id: draft.id, state: draft.state }) : view(draft);
    }
    if (!('id' in input) || !job || input.id !== job.id) return unavailable();
    if (input.op === 'status' || input.op === 'withdraw') {
      if (!job.connection || job.connection !== input.connection) return unavailable();
      if (input.op === 'withdraw' && job.state === 'review') {
        await this.clear();
        return Response.json({ id: job.id, state: 'withdrawn' });
      }
      return progressView(job);
    }
    if (input.op === 'discard') { await this.clear(); return view(); }
    if (input.op === 'download' && job.saved) {
      const file = officeFiles[job.app];
      return new Response(await this.read(job), { headers: {
        'content-type': 'application/vnd.oasis.opendocument.' + file.mime,
        'content-disposition': 'attachment; filename="Eavesy.' + file.extension + '"',
      } });
    }
    if (job.research && job.state === 'review') {
      if (input.op !== 'research') return unavailable();
      job.expires = Date.now() + day;
      job.state = 'researching';
      await this.commit(job);
      return view(job);
    }
    if (job.research && ((input.op === 'pause' && job.state === 'researching') ||
        (input.op === 'resume' && job.state === 'paused'))) {
      job.state = input.op === 'pause' ? 'paused' : 'researching';
      await this.commit(job);
      return view(job);
    }
    if (input.op === 'recover') {
      const now = Date.now();
      if (job.state !== 'sleeping' || !job.saved || job.recovered || !job.recoverUntil ||
          job.recoverUntil <= now + 90000) return unavailable();
      job.until = job.recoverUntil;
      job.recoverUntil = undefined;
      job.recovered = true;
      job.state = 'starting';
      job.startBy = now + 90000;
      await this.commit(job);
      return view(job);
    }
    const reviewed = job.state === 'review' && !!job.workflow;
    if ((input.op === 'run') !== reviewed && (input.op === 'start' || input.op === 'run')) return unavailable();
    if ((input.op === 'start' || input.op === 'run') && ['review', 'sleeping', 'failed'].includes(job.state)) {
      if (this.host.running) await this.host.destroy();
      const now = Date.now();
      if (job.state === 'review') job.expires = now + day;
      if (job.expires <= now + 2 * minute) return error('This document expires soon. Download the saved copy.');
      this.launch(job);
      await this.commit(job);
      return view(job);
    }
    if (input.op === 'sleep' && job.state === 'starting') {
      await this.suspend(job);
      return view(job);
    }
    if (job.state !== 'ready') return unavailable();
    const plan = job.workflow;
    if (plan && (plan.phase === 'running' || plan.phase === 'paused' || plan.recoveryId)) {
      if (job.applying) return unavailable();
      if (input.op === 'pause' && plan.phase === 'running') plan.phase = 'paused';
      else if (input.op === 'resume' && plan.phase === 'paused') plan.phase = 'running';
      else if (input.op === 'continue' && plan.phase === 'interrupted' &&
          plan.recoveryId && input.recoveryId === plan.recoveryId) {
        plan.phase = 'running';
        delete plan.recoveryId;
      } else if (input.op === 'takeover') {
        plan.phase = 'stopped';
        delete plan.recoveryId;
      } else if (input.op !== 'frame') return unavailable();
      if (input.op !== 'frame') {
        await this.commit(job);
        return view(job);
      }
    }
    if (input.op === 'save' || input.op === 'sleep') {
      let file: ArrayBuffer;
      try { file = await this.remote(job, { op: 'save' }); }
      catch {
        if (job.recoverUntil || !this.host.running) return unavailable();
        return error('Unable to save. The desktop stays open until the displayed deadline. Finish any cell edit or dialog and try again.');
      }
      await this.commit(job, file);
      if (input.op === 'sleep') await this.suspend(job);
      return view(job);
    }
    if (input.op === 'frame' || input.op === 'key' || input.op === 'type' || input.op === 'click') {
      try {
        const frame = await this.remote(job, input);
        return new Response(frame, { headers: { 'content-type': 'image/jpeg' } });
      } catch {
        return unavailable();
      }
    }
    return unavailable();
  }
}
