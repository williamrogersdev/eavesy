import type { DurableObjectNamespace } from '@cloudflare/workers-types';
import type { ComputerRequest } from '../lib/cloud-computer';

export interface ComputerEnv {
  COMPUTERS?: DurableObjectNamespace;
}

// Only server code chooses the owner and the connection. The container has
// no public URL, no account credentials and no direct access to Eavesy.
export async function computer(env: ComputerEnv, owner: string, command: ComputerRequest) {
  const ns = env.COMPUTERS;
  if (!ns || !owner) throw new Error('Cloud computer unavailable');
  return ns.get(ns.idFromName(owner)).fetch('https://computer.internal/', {
    method: 'POST', body: JSON.stringify(command),
  });
}
