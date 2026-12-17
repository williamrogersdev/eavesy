import type { BrowserRun, D1Database } from '@cloudflare/workers-types';
import { consumeRateLimit, refundRateLimit } from './rate-limit-store';

export class BrowserJobError extends Error {}
export interface PageResult { url: string; text?: string; manual?: boolean; truncated?: boolean; failed?: boolean }
export interface BrowserJob {
  id: string;
  connection: string | null;
  urls: string[];
  results: PageResult[];
  state: string;
  expiresAt: number;
  completed: number;
}
interface Row {
  id: string;
  connection: string | null;
  connection_id: string | null;
  urls: string;
  results: string;
  state: string;
  expires_at: number;
  completed: number;
}

export function publicPages(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 50) throw new BrowserJobError('Choose 1–50 public HTTPS pages.');
  const pages = raw.map((input) => {
    if (typeof input === 'string' && input.length <= 300 &&
        /^https:\/\/[a-z0-9.-]+(?:\/[a-z0-9._~/-]*)?$/i.test(input)) {
      let url: URL;
      try { url = new URL(input); } catch { throw new BrowserJobError('Invalid website address.'); }
      const labels = url.hostname.split('.');
      const suffix = labels.at(-1)!;
      if (labels.length >= 2 && /^[a-z]{2,63}$/.test(suffix) &&
          !['internal', 'local', 'localhost', 'home', 'lan', 'onion', 'arpa'].includes(suffix) &&
          labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l) && !l.startsWith('xn--'))) {
        return url.href;
      }
    }
    throw new BrowserJobError('Use public HTTPS URLs with simple paths and no account details, parameters or fragments.');
  });
  return [...new Set(pages)];
}

function present(row: Row): BrowserJob {
  return { id: row.id, completed: row.completed, connection: row.connection_id ? (row.connection || 'Agent') : null,
    urls: JSON.parse(row.urls) as string[], results: JSON.parse(row.results) as PageResult[], state: row.state, expiresAt: row.expires_at };
}

const selectJob = (details: boolean) =>
  `SELECT j.id,j.state,j.urls,j.connection_id,j.expires_at,t.name AS connection,
  json_array_length(j.results) AS completed,${details ? 'j.results' : "'[]' AS results"}
  FROM browser_jobs j LEFT JOIN mcp_tokens t ON j.connection_id=t.id`;
const active = "j.expires_at > ? AND (j.connection_id IS NULL OR (t.user_id=j.user_id AND t.revoked_at IS NULL AND COALESCE(t.refresh_expires_at,t.expires_at,t.created_at+7776000000)>? AND EXISTS(SELECT 1 FROM json_each(t.scopes_json) WHERE value IN ('write','workspace'))))";

export async function proposeBrowserJob(db: D1Database, user: string, connection: string | null, raw: unknown) {
  const urls = publicPages(raw);
  const rate = await consumeRateLimit(db, { key: 'browser-proposals:' + user, windowSec: 600, limit: 12, failMode: 'closed' });
  if (!rate.allowed) throw new BrowserJobError('Too many proposals. Try again later.');
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.prepare("INSERT INTO browser_jobs (id,user_id,connection_id,urls,state,created_at,expires_at) VALUES (?,?,?,?,'review',?,?)")
    .bind(id, user, connection, JSON.stringify(urls), now, now + 3600000).run();
  return { id, state: 'review' };
}

export async function listBrowserJobs(db: D1Database, user: string, id?: string, connection?: string) {
  const now = Date.now();
  const visibility = connection ? active : 'j.expires_at > ?';
  const rows = await db.prepare(selectJob(!!id) + ' WHERE j.user_id=? AND ' + visibility +
    (id ? ' AND j.id=?' : '') + (connection ? ' AND j.connection_id=?' : '') + ' ORDER BY j.created_at DESC LIMIT 100')
    .bind(user, now, ...(connection ? [now] : []), ...(id ? [id] : []), ...(connection ? [connection] : [])).all<Row>();
  return rows.results.map(present);
}

export async function decideBrowserJob(db: D1Database, user: string, id: string, action: 'approve' | 'pause' | 'resume' | 'stop' | 'delete',
  enqueue: (id: string) => Promise<void>) {
  if (action === 'delete') {
    await db.prepare('DELETE FROM browser_jobs WHERE user_id=? AND id=?').bind(user, id).run();
    return;
  }
  if (action === 'stop') {
    await db.prepare("UPDATE browser_jobs SET state='stopped' WHERE user_id=? AND id=? AND state IN ('review','queued','running','paused')")
      .bind(user, id).run();
    return;
  }
  if (action === 'pause') {
    // A negative pause ID distinguishes repeated pauses on the same page
    // from each other and from positive processing leases.
    const paused = await db.prepare("UPDATE browser_jobs SET state='paused',lease=-(1 + abs(random() % 4503599627370496)) WHERE user_id=? AND id=? AND state IN ('queued','running') AND expires_at>?")
      .bind(user, id, Date.now()).run();
    if (!paused.meta.changes) throw new BrowserJobError('Job already changed. Refresh the list.');
    return;
  }
  const reviewTime = Date.now();
  const job = await db.prepare(selectJob(false) + ' WHERE j.user_id=? AND j.id=? AND ' + active)
    .bind(user, id, reviewTime, reviewTime).first<Row>();
  if (action === 'resume') {
    if (job?.state !== 'paused') throw new BrowserJobError('Job expired, changed or disconnected.');
    const resumePolicy = { key: 'browser-resumes:' + user, windowSec: 3600, limit: 12, failMode: 'closed' as const };
    const rate = await consumeRateLimit(db, resumePolicy, reviewTime);
    if (!rate.allowed) throw new BrowserJobError('Too many resumes. Try again later.');
    const queued = await db.prepare("UPDATE browser_jobs SET state='queued' WHERE user_id=? AND id=? AND state='paused' AND expires_at>?")
      .bind(user, id, Date.now()).run();
    if (!queued.meta.changes) {
      await refundRateLimit(db, resumePolicy, reviewTime);
      throw new BrowserJobError('Job already changed. Refresh the list.');
    }
    try { await enqueue(id); }
    catch {
      const rolledBack = await db.prepare("UPDATE browser_jobs SET state='paused' WHERE id=? AND state='queued'").bind(id).run();
      if (rolledBack.meta.changes) await refundRateLimit(db, resumePolicy, reviewTime);
      throw new BrowserJobError('Could not resume. Refresh the list and try again.');
    }
    return;
  }
  if (job?.state !== 'review') throw new BrowserJobError('Request expired or already handled.');
  const policy = { key: 'browser-runs:' + user, units: Math.ceil(publicPages(JSON.parse(job.urls)).length / 8), windowSec: 86400, limit: 10, failMode: 'closed' as const };
  const rate = await consumeRateLimit(db, policy, reviewTime);
  if (!rate.allowed) throw new BrowserJobError('Daily limit reached. Try again tomorrow.');
  const now = Date.now();
  const update = await db.prepare("UPDATE browser_jobs SET state='queued',expires_at=? WHERE user_id=? AND id=? AND state='review' AND expires_at>?")
    .bind(now + 86400000, user, id, now).run();
  if (!update.meta.changes) {
    await refundRateLimit(db, policy, reviewTime);
    throw new BrowserJobError('Request expired or already handled.');
  }
  try { await enqueue(id); }
  catch {
    const failed = await db.prepare("UPDATE browser_jobs SET state='failed' WHERE id=? AND state='queued'").bind(id).run();
    if (failed.meta.changes) await refundRateLimit(db, policy, reviewTime);
    throw new BrowserJobError('Could not queue the request.');
  }
}

export async function readPublicPage(browser: BrowserRun, url: string): Promise<PageResult> {
  // No credentials or scripts. Restrict each render to its exact approved document.
  const pattern = '^' + url.replace(/[.]/g, '\\.') + '$';
  const response = await browser.quickAction('markdown', {
    url, setJavaScriptEnabled: false, allowRequestPattern: [pattern], allowResourceTypes: ['document'],
    gotoOptions: { timeout: 15000, waitUntil: 'domcontentloaded' },
  });
  if (!response.ok || !response.body) return { url, failed: true };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let content = '';
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    content += decoder.decode(part.value as Uint8Array, { stream: true });
    if (content.length > 1000000) { await reader.cancel(); return { url, failed: true }; }
  }
  const payload = JSON.parse(content + decoder.decode()) as { success?: boolean; result?: unknown } | null;
  if (payload?.success !== true || typeof payload.result !== 'string' || !payload.result.trim()) return { url, failed: true };
  return { url, text: payload.result.slice(0, 4000), truncated: payload.result.length > 4000 };
}

export class BrowserBusyError extends Error {}

export async function runBrowserJob(db: D1Database, browser: BrowserRun | undefined, id: string, enqueue?: () => Promise<unknown>) {
  if (!browser) throw new Error('Missing browser binding');
  // One owner per delivery. A crashed worker can be replaced after the
  // maximum queue execution window, resuming at the first unsaved page.
  const lease = Date.now();
  const claim = await db.prepare("UPDATE browser_jobs SET state='running', lease=? WHERE id=? AND (state='queued' OR (state='running' AND (lease IS NULL OR lease<?)))")
    .bind(lease, id, lease - 15 * 60_000).run();
  if (!claim.meta.changes) {
    const busy = await db.prepare("SELECT 1 FROM browser_jobs WHERE id=? AND state='running'").bind(id).first();
    if (busy) throw new BrowserBusyError('Browser job already running');
    return;
  }
  try {
    for (let index = 0; index < 8; index++) {
      const now = Date.now();
      const row = await db.prepare(selectJob(true) + " WHERE j.id=? AND j.lease=? AND j.state='running' AND " + active)
        .bind(id, lease, now, now).first<Row>();
      if (!row) {
        await db.prepare("UPDATE browser_jobs SET state='stopped' WHERE id=? AND lease=? AND state='running'").bind(id, lease).run();
        return;
      }
      const job = present(row);
      const pages = publicPages(job.urls);
      const url = pages[job.results.length];
      if (!url) return;
      const page = await readPublicPage(browser, url).catch(() => ({ url, failed: true }));
      const results = [...job.results, page];
      const state = results.length < pages.length ? 'running' : results.every((r) => r.failed) ? 'failed' :
        results.some((r) => r.failed) ? 'partial' : 'complete';
      const saved = await db.prepare("UPDATE browser_jobs SET state=?,results=? WHERE id=? AND state='running' AND lease=? AND results=?")
        .bind(state, JSON.stringify(results), id, lease, row.results).run();
      if (!saved.meta.changes || state !== 'running') return;
    }
    // Release between batches. If sending fails, the original message retries
    // and continues at the first unsaved page. Paused jobs stay paused.
    const released = await db.prepare("UPDATE browser_jobs SET state='queued',lease=NULL WHERE id=? AND state='running' AND lease=?")
      .bind(id, lease).run();
    if (released.meta.changes) {
      if (!enqueue) throw new Error('Missing browser continuation');
      await enqueue();
    }
  } catch (error) {
    await db.prepare("UPDATE browser_jobs SET lease=NULL WHERE id=? AND lease=? AND state='running'").bind(id, lease).run();
    throw error;
  }
}
