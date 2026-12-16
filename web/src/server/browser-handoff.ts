import type { BrowserWorker } from '@cloudflare/puppeteer';
import type { D1Database } from '@cloudflare/workers-types';
import { BrowserJobError, publicPages } from './browser-jobs';
import { consumeRateLimit } from './rate-limit-store';

interface Input { id: string; url: string; index: number }
const invalid = 'Page changed or job no longer paused. Refresh the job list.';

async function paused(db: D1Database, owner: string, input: Input) {
  const found = await db.prepare(`SELECT 1 FROM browser_jobs WHERE user_id=? AND id=?
    AND state='paused' AND expires_at>? AND json_array_length(results)=?
    AND json_extract(urls,?)=?`)
    .bind(owner, input.id, Date.now(), input.index, '$[' + input.index + ']', input.url).first();
  return !!found;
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

async function launch(hostname: string, binding: BrowserWorker) {
  const puppeteer = await import('@cloudflare/puppeteer');
  return puppeteer.launch(binding, { keep_alive: 60000, guardrails: { allowedDomains: [hostname] } });
}

// Stream the private link only to the requesting owner's original response.
// Never store it in the job, logs, an agent result or a notification.
export async function openLivePage(db: D1Database, owner: string, input: Input, binding: BrowserWorker,
  start = launch) {
  const [url] = publicPages([input.url]);
  if (url !== input.url || !await paused(db, owner, input)) throw new BrowserJobError(invalid);
  const rate = await consumeRateLimit(db, { key: 'live-page:' + owner, limit: 5, windowSec: 86400, failMode: 'closed' });
  if (!rate.allowed) throw new BrowserJobError('Daily live tab limit reached.');
  const encoder = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    cancel() { closed = true; },
    async start(controller) {
      const send = (data: object) => {
        if (!closed) controller.enqueue(encoder.encode(JSON.stringify(data) + '\n'));
      };
      let browser: Awaited<ReturnType<typeof launch>> | undefined;
      const closeStream = () => {
        if (!closed) {
          closed = true;
          controller.close();
        }
      };
      const deadline = setTimeout(closeStream, 30000);
      try {
        browser = await start(new URL(url).hostname, binding);
        if (closed || !await paused(db, owner, input)) return;
        const page = await browser.newPage();
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        const cdp = await page.createCDPSession();
        await cdp.send('Cloudflare.handoff', { instructions: 'Review the public page. Return to Eavesy to save your own note.', timeout: 120000 });
        const view = await cdp.send('Cloudflare.getLiveView', { mode: 'tab', expiresInMs: 60000 });
        const link = new URL(view.devtoolsFrontendUrl);
        if (link.origin !== 'https://live.browser.run' || link.username || link.password || !await paused(db, owner, input)) return;
        clearTimeout(deadline);
        send({ link: link.href });
        const end = Date.now() + 120000;
        while (!closed && Date.now() < end) {
          await new Promise((resolve) => setTimeout(resolve, 4000));
          if (closed || !await paused(db, owner, input) || !(await cdp.send('Cloudflare.getHandoffState')).active) break;
          send({ active: true });
        }
      } catch { send({ unavailable: true }); }
      finally {
        clearTimeout(deadline);
        closeStream();
        if (browser) await browser.close().catch(() => {});
      }
    },
  });
  return new Response(stream, { headers: {
    'content-type': 'application/x-ndjson', 'cache-control': 'private, no-store, no-transform',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  } });
}
