import type { BrowserWorker } from '@cloudflare/puppeteer';
import type { D1Database } from '@cloudflare/workers-types';
import { BrowserJobError, publicPages } from './browser-jobs';
import { consumeRateLimit, refundRateLimit } from './rate-limit-store';

export interface Input { id: string; url: string; index: number }
const invalid = 'Page changed or job no longer paused. Refresh the job list.';

export async function pausedPage(db: D1Database, owner: string, input: Input) {
  const found = await db.prepare(`SELECT coalesce(lease,0) AS pauseId FROM browser_jobs WHERE user_id=? AND id=?
    AND state='paused' AND expires_at>? AND json_array_length(results)=?
    AND json_extract(urls,?)=?`)
    .bind(owner, input.id, Date.now(), input.index, '$[' + input.index + ']', input.url).first<{ pauseId: number }>();
  return found;
}

// A manual note is never taken from the browser automatically. Record it only
// for the reviewed page, even when two owner windows submit concurrently.
export async function saveNote(db: D1Database, owner: string, input: Input, text: string) {
  const result = JSON.stringify({ url: input.url, text, manual: true });
  const saved = await db.prepare(`UPDATE browser_jobs SET
    state=CASE WHEN json_array_length(results)+1<json_array_length(urls) THEN 'paused'
      WHEN EXISTS(SELECT 1 FROM json_each(results) WHERE json_extract(value,'$.failed')=1) THEN 'partial'
      ELSE 'complete' END, results=json_insert(results,'$[#]',json(?))
    WHERE user_id=? AND id=? AND state='paused' AND expires_at>?
      AND json_array_length(results)=? AND json_extract(urls,?)=?`)
    .bind(result, owner, input.id, Date.now(), input.index, '$[' + input.index + ']', input.url).run();
  if (!saved.meta.changes) throw new BrowserJobError(invalid);
}

export async function launch(hostname: string, binding: BrowserWorker) {
  const puppeteer = await import('@cloudflare/puppeteer');
  return puppeteer.launch(binding, { keep_alive: 60000, guardrails: { allowedDomains: [hostname] } });
}

export async function reserveLive(db: D1Database, owner: string) {
  const now = Date.now();
  const policy = { key: 'live-page:' + owner, limit: 5, windowSec: 86400, failMode: 'closed' as const };
  // Bound failed launches separately even when the daily slot is refunded.
  const attempts = await consumeRateLimit(db, { key: 'live-attempts:' + owner, limit: 10, windowSec: 3600, failMode: 'closed' });
  if (!attempts.allowed) throw new BrowserJobError('Too many live tab attempts. Try later.');
  if (!(await consumeRateLimit(db, policy, now)).allowed) throw new BrowserJobError('Daily live tab limit reached.');
  return () => refundRateLimit(db, policy, now);
}

// Stream the private link only to the requesting owner's original response.
// Never store it in the job, logs, an agent result or a notification.
export async function openLivePage(db: D1Database, owner: string, input: Input, binding: BrowserWorker,
  start = launch) {
  const [url] = publicPages([input.url]);
  if (url !== input.url || !await pausedPage(db, owner, input)) throw new BrowserJobError(invalid);
  if (!binding) throw new BrowserJobError('Live browser unavailable.');
  const refund = await reserveLive(db, owner);
  const encoder = new TextEncoder();
  let canceled = false;
  let interrupt: () => void;
  const interrupted = new Promise<void>((resolve) => { interrupt = resolve; });
  const stream = new ReadableStream<Uint8Array>({
    cancel() { canceled = true; interrupt(); },
    async start(controller) {
      let ended = false;
      let delivered = false;
      let browser: Awaited<ReturnType<typeof launch>> | undefined;
      const send = (data: object) => {
        if (!ended && !canceled) controller.enqueue(encoder.encode(JSON.stringify(data) + '\n'));
      };
      let timer = setTimeout(interrupt, 30000);
      async function review() {
        const instance = await start(new URL(url).hostname, binding);
        if (ended || canceled) return instance.close();
        browser = instance;
        if (!await pausedPage(db, owner, input) || ended || canceled) return;
        const page = await instance.newPage();
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        const cdp = await page.createCDPSession();
        await cdp.send('Cloudflare.handoff', { instructions: 'Review the public page. Return to Eavesy to save your own note.', timeout: 120000 });
        const view = await cdp.send('Cloudflare.getLiveView', { mode: 'tab', expiresInMs: 60000 });
        const link = new URL(view.devtoolsFrontendUrl);
        if (link.origin !== 'https://live.browser.run' || link.username || link.password ||
          !await pausedPage(db, owner, input) || ended || canceled) return;
        clearTimeout(timer);
        timer = setTimeout(interrupt, 120000);
        send({ link: link.href });
        delivered = true;
        while (!ended && !canceled) {
          await new Promise((resolve) => setTimeout(resolve, 4000));
          if (ended || canceled || !await pausedPage(db, owner, input) || !(await cdp.send('Cloudflare.getHandoffState')).active) break;
          send({ active: true });
        }
      }
      try {
        await Promise.race([review(), interrupted]);
      } catch { send({ unavailable: true }); }
      finally {
        ended = true;
        clearTimeout(timer);
        const cleanup = browser?.close().catch(() => {});
        if (!delivered) await refund();
        if (cleanup) await Promise.race([cleanup, new Promise((resolve) => setTimeout(resolve, 2000))]);
        if (!canceled) controller.close();
      }
    },
  });
  return new Response(stream, { headers: {
    'content-type': 'application/x-ndjson', 'cache-control': 'private, no-store, no-transform',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  } });
}
