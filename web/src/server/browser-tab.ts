import { DurableObject } from 'cloudflare:workers';
import type { BrowserWorker } from '@cloudflare/puppeteer';
import type { D1Database } from '@cloudflare/workers-types';
import { launch, pausedPage, reserveLive, type Input } from './browser-handoff';
import { publicPages, BrowserJobError } from './browser-jobs';

type Env = { DB: D1Database; BROWSER: BrowserWorker };
type Action = 'open' | 'return' | 'status' | 'close';
type Browser = Awaited<ReturnType<typeof launch>>;
type Page = Awaited<ReturnType<Browser['newPage']>>;
type Control = Awaited<ReturnType<Page['createCDPSession']>>;
type Review = { pauseId: number; views: number; owner: string; input: Input; until: number };
type Saved = Review & { browserId: string; handoffId: string };
type Live = Review & { browser?: Browser; control?: Control; handoffId?: string; failures?: number };
type Save = (state?: Saved) => Promise<void>;

async function reconnect(binding: BrowserWorker, id: string) {
  const puppeteer = await import('@cloudflare/puppeteer');
  return puppeteer.connect(binding, id);
}
const lifetime = 10 * 60_000;
const missing = 'The tab ended. Start another tab to review this page.';

async function bounded<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// Each object is addressed by owner and job. Only this object's storage
// supplies the provider IDs. Viewer links and page contents are never saved.
export class TabController {
  private live?: Live;
  constructor(private env: Env, private schedule: (time: number) => Promise<void>, private start = launch,
    private save?: Save, private connect = reconnect) {}

  async restore(saved: Saved) {
    if (this.live) return;
    const tab: Live = { ...saved };
    this.live = tab;
    // Stay within the constructor's startup window. Retry only a transient
    // failure, never a missing handoff or a changed job.
    for (let attempt = 0; attempt < 2; attempt++) {
      let pending: Promise<Control | undefined> | undefined;
      let claimed = false;
      try {
        if (!await this.valid(tab)) break;
        tab.browser ??= await this.attach(tab, saved.browserId);
        if (!await this.valid(tab)) break;
        pending = this.findControl(tab.browser, saved.handoffId);
        const control = await bounded(pending, Math.min(4000, Math.max(0, tab.until - Date.now())));
        if (!control || !await this.valid(tab)) break;
        await this.schedule(Math.min(tab.until, Date.now() + 8000));
        if (this.live !== tab || Date.now() >= tab.until) break;
        tab.control = control;
        claimed = true;
        return;
      } catch {
        if (attempt || tab.until <= Date.now() + 1000 || this.live !== tab) break;
      } finally {
        // The lookup can finish after its caller timed out. Release even
        // late responses without disturbing a subsequent successful lookup.
        if (!claimed && pending) void pending.then(control => control?.detach()).catch(() => {});
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    await this.close(tab);
  }

  private async attach(tab: Live, id: string) {
    const pending = this.connect(this.env.BROWSER, id);
    try { return await bounded(pending, Math.min(4000, Math.max(0, tab.until - Date.now()))); }
    catch (error) {
      // A late connection must not shut down a browser claimed by a retry.
      void pending.then(browser => this.live === tab ? browser.disconnect() : browser.close()).catch(() => {});
      throw error;
    }
  }

  private async findControl(browser: Browser, id: string) {
    for (const page of await browser.pages()) {
      const control = await page.createCDPSession();
      try {
        const state = await control.send('Cloudflare.getHandoffState');
        if (state.active && state.handoffId === id) return control;
      } catch (error) {
        await control.detach().catch(() => {});
        throw error;
      }
      await control.detach();
    }
  }

  private async persist(tab: Live) {
    if (!this.save || this.live !== tab) return;
    const { owner, input, until, pauseId, views, handoffId } = tab;
    const browserId = tab.browser?.sessionId();
    if (!browserId || !handoffId) throw new BrowserJobError('Unable to retain this live tab.');
    await this.save({ owner, input, until, pauseId, views, handoffId, browserId });
  }

  private async close(tab: Live) {
    if (this.live !== tab) return;
    this.live = undefined;
    await Promise.all([
      this.save?.(),
      tab.browser && bounded(tab.browser.close(), 2500).catch(() => {}),
    ]);
  }

  private async valid(tab: Live) {
    return this.live === tab && tab.until > Date.now() &&
      (await pausedPage(this.env.DB, tab.owner, tab.input))?.pauseId === tab.pauseId && this.live === tab && tab.until > Date.now();
  }

  async check() {
    const tab = this.live;
    if (!tab) return;
    try {
      if (!await this.valid(tab) || (tab.control &&
          !(await bounded(tab.control.send('Cloudflare.getHandoffState'), 4000)).active)) {
        await this.close(tab);
      } else if (this.live === tab) {
        tab.failures = 0;
        await this.schedule(Math.min(tab.until, Date.now() + 8000));
      }
    } catch {
      if (this.live !== tab) return;
      if (tab.until <= Date.now() || tab.failures) await this.close(tab);
      else {
        tab.failures = 1;
        await this.schedule(Math.min(tab.until, Date.now() + 2000));
      }
    }
  }

  async request(owner: string, input: Input, action: Action) {
    const previous = this.live;
    if (previous && previous.owner !== owner) throw new BrowserJobError('Tab unavailable.');
    if (action === 'close') {
      if (previous && previous.input.id === input.id && previous.input.index === input.index &&
          previous.input.url === input.url) await this.close(previous);
      return { until: 0 };
    }
    const page = await pausedPage(this.env.DB, owner, input);
    if (!page || publicPages([input.url])[0] !== input.url) throw new BrowserJobError('Refresh the paused job.');
    // Another request may have opened or replaced the tab during the read.
    if (this.live !== previous) throw new BrowserJobError('The tab changed. Refresh the job.');
    let tab = this.live;
    if (tab && (tab.pauseId !== page.pauseId || tab.input.index !== input.index || tab.input.url !== input.url || tab.input.id !== input.id ||
        Date.now() >= tab.until)) {
      await this.close(tab);
      tab = this.live;
      if (tab) throw new BrowserJobError('The tab changed. Refresh the job.');
    }
    if (action === 'status') return { until: tab?.until ?? 0, starting: !!tab && !tab.control };
    if (tab) {
      if (!tab.control) throw new BrowserJobError('The tab is starting. Check again shortly.');
      try { return await this.view(tab, tab.control); }
      catch (error) {
        if (error instanceof BrowserJobError) throw error;
        throw new BrowserJobError('Could not reconnect. Try Return to live tab again, or choose End tab.');
      }
    }
    if (action === 'return') throw new BrowserJobError(missing);
    // Claim synchronously before any rate-limit or browser I/O.
    const created: Live = { owner, input, pauseId: page.pauseId, views: 0, until: Date.now() + lifetime };
    this.live = created;
    let refund: Awaited<ReturnType<typeof reserveLive>> | undefined;
    try {
      refund = await reserveLive(this.env.DB, owner);
      await this.schedule(Date.now() + 8000);
      return await bounded(this.prepare(created), 30000);
    } catch (error) {
      await Promise.allSettled([this.close(created), refund?.()]);
      throw error;
    }
  }

  private async prepare(tab: Live) {
    if (!await this.valid(tab)) throw new BrowserJobError(missing);
    const browser = await this.start(new URL(tab.input.url).hostname, this.env.BROWSER);
    if (this.live !== tab) { await browser.close(); throw new BrowserJobError(missing); }
    tab.browser = browser;
    const page = await browser.newPage();
    if (!await this.valid(tab)) throw new BrowserJobError(missing);
    await page.goto(tab.input.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const control = await page.createCDPSession();
    const handoff = await control.send('Cloudflare.handoff', { instructions: 'Review this public page. Choose Done to close the tab.', timeout: lifetime });
    tab.handoffId = handoff.handoffId;
    const view = await this.view(tab, control);
    tab.control = control;
    return view;
  }

  private async view(tab: Live, control: Control) {
    if (++tab.views > 30) throw new BrowserJobError('Viewer limit reached. End this tab to start over.');
    await this.persist(tab);
    const state = await bounded(control.send('Cloudflare.getHandoffState'), 4000);
    if (!state.active || (tab.handoffId && state.handoffId !== tab.handoffId)) {
      await this.close(tab);
      throw new BrowserJobError(missing);
    }
    const view = await bounded(control.send('Cloudflare.getLiveView', { mode: 'tab', expiresInMs: 60000 }), 5000);
    const link = new URL(view.devtoolsFrontendUrl);
    if (link.origin !== 'https://live.browser.run' || link.username || link.password ||
        !await this.valid(tab)) throw new BrowserJobError(missing);
    tab.failures = 0;
    return { until: tab.until, link: link.href };
  }
}

export class BrowserTab extends DurableObject<Env> {
  private tabs: TabController;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.tabs = new TabController(env, (time) => ctx.storage.setAlarm(time), launch, async saved => {
      if (saved) await ctx.storage.put('review', saved);
      else await ctx.storage.delete('review');
    });
    void ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get<Saved>('review');
      if (saved) await this.tabs.restore(saved);
    });
  }

  async manage(owner: string, input: Input, action: Action) {
    try { return await this.tabs.request(owner, input, action); }
    catch (error) {
      return { error: error instanceof BrowserJobError ? error.message : 'Cloud tab unavailable. Check the job before trying again.' };
    }
  }

  async alarm() { await this.tabs.check(); }
}
