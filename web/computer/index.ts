import type { BrowserRun } from '@cloudflare/workers-types';
import { DurableObject } from 'cloudflare:workers';
import { ComputerController } from './machine';
import type { ComputerRequest } from '../src/lib/cloud-computer';

// There is no public fetch handler. Only Eavesy Workers bind this object.
type Env = { BROWSER: BrowserRun };
export class Computer extends DurableObject<Env> {
  private machine = new ComputerController(this.ctx.storage, this.ctx.container!, this.env.BROWSER);
  private tail = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The timeout belongs to this Durable Object instance. Reapply it
    // after eviction or a Worker rollout if the same desktop is still up.
    if (ctx.container?.running) {
      void ctx.blockConcurrencyWhile(() => this.machine.keepUntilCheckpoint());
    }
  }

  // Serialize alarm snapshots, inputs, close and account removal, including
  // across provider I/O. Never replay an input on a connection failure.
  private enqueue<T>(fn: () => Promise<T>) {
    const next = this.tail.then(fn);
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  async fetch(request: Request) {
    const command = await request.json<ComputerRequest>();
    return this.enqueue(() => this.machine.handle(command));
  }

  async alarm() { await this.enqueue(() => this.machine.alarm()); }
}
