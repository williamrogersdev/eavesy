import { DurableObject } from 'cloudflare:workers';
import { ComputerController } from './machine';
import type { ComputerRequest } from '../src/lib/cloud-computer';

// There is no public fetch handler. Only Eavesy Workers bind this object.
export class Computer extends DurableObject {
  private machine = new ComputerController(this.ctx.storage, this.ctx.container!);
  private tail = Promise.resolve();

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
