import { validDraft, type ComputerRequest, type ComputerView, type Control } from '../src/lib/cloud-computer';

type Job = ComputerView & { connection: string | null; parts: number; startBy: number };
const minute = 60_000;
const day = 1440 * minute;
const unavailable = () => Response.json({ error: 'Refresh the cloud computer and try again.' }, { status: 409 });
const error = (message: string) => Response.json({ error: message }, { status: 400 });
const part = (index: number) => 'file-' + index;
const snapshotLimit = 1024 * 1024;

function view(job?: Job) {
  if (!job) return Response.json(null);
  const { id, app, content, agent, state, until, expires, saved } = job;
  return Response.json({ id, app, content, agent, state, until, expires, saved });
}

export class ComputerController {
  constructor(private store: DurableObjectStorage, private host: Container) {}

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
    const next = job.state === 'starting' ? Date.now() + 1000 :
      job.state === 'ready' ? Math.min(job.until, Date.now() + minute) : job.expires;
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

  private async remote(job: Job, input: Control | { op: 'prepare'; app: string; content: string; restore?: string }) {
    if (!this.host.running || Date.now() >= job.until) throw new Error('Desktop not running');
    const response = await this.host.getTcpPort(8080).fetch('http://desktop/', {
      method: 'POST', body: JSON.stringify({ ...input, id: job.id }), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Desktop unavailable');
    return response.arrayBuffer();
  }

  private async suspend(job: Job) {
    if (this.host.running) await this.host.destroy();
    job.state = job.saved ? 'sleeping' : 'failed';
    job.until = 0;
    await this.commit(job);
  }

  private async current() {
    const job = await this.store.get<Job>('job');
    if (!job) return;
    if (job.expires <= Date.now()) { await this.clear(); return; }
    if ((job.state === 'ready' && !this.host.running) || (job.until && job.until <= Date.now())) {
      await this.suspend(job);
    }
    return job;
  }

  async alarm() {
    const job = await this.current();
    if (!job) return;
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
      await this.commit(job, file);
    } else if (job.state === 'ready') {
      await this.store.setAlarm(Math.min(job.until, Date.now() + minute));
      try { await this.commit(job, await this.remote(job, { op: 'save' })); }
      catch { /* Keep the previous checkpoint and retry at the next alarm. */ }
    } else await this.store.setAlarm(job.expires);
  }

  async handle(input: ComputerRequest): Promise<Response> {
    if (input.op === 'purge') { await this.clear(); return Response.json(null); }
    const job = await this.current();
    if (input.op === 'current') return view(job);
    if (input.op === 'propose') {
      if (job) return error('Finish or discard the existing cloud document first.');
      if (!validDraft(input.app, input.content)) return error('Check the document size and format.');
      const draft: Job = { id: crypto.randomUUID(), content: input.content, app: input.app, agent: !!input.connection,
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
      return Response.json({ id: job.id, state: job.state, saved: !!job.saved });
    }
    if (input.op === 'discard') { await this.clear(); return view(); }
    if (input.op === 'download' && job.saved) {
      const calc = job.app === 'calc';
      return new Response(await this.read(job), { headers: {
        'content-type': 'application/vnd.oasis.opendocument.' + (calc ? 'spreadsheet' : 'text'),
        'content-disposition': 'attachment; filename="Eavesy.' + (calc ? 'ods' : 'odt') + '"',
      } });
    }
    if (input.op === 'start' && ['review', 'sleeping', 'failed'].includes(job.state)) {
      if (this.host.running) await this.host.destroy();
      const now = Date.now();
      if (job.state === 'review') job.expires = now + day;
      if (job.expires <= now + 2 * minute) return error('This document expires soon. Download the saved copy.');
      job.state = 'starting';
      job.startBy = now + 90_000;
      job.until = Math.min(job.expires, now + 20 * minute);
      await this.commit(job);
      return view(job);
    }
    if (input.op === 'sleep' && job.state === 'starting') {
      await this.suspend(job);
      return view(job);
    }
    if (job.state !== 'ready') return unavailable();
    if (input.op === 'save' || input.op === 'sleep') {
      let file: ArrayBuffer;
      try { file = await this.remote(job, { op: 'save' }); }
      catch { return error('Unable to save. The desktop stays open until the displayed deadline. Finish any cell edit or dialog and try again.'); }
      await this.commit(job, file);
      if (input.op === 'sleep') await this.suspend(job);
      return view(job);
    }
    if (input.op === 'frame' || input.op === 'key' || input.op === 'type' || input.op === 'click') {
      const frame = await this.remote(job, input);
      return new Response(frame, { headers: { 'content-type': 'image/jpeg' } });
    }
    return unavailable();
  }
}
