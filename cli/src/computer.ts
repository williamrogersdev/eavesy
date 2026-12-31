// `eavesy connect` and `eavesy status`: connecting this computer's agents to Eavesy, and whether they are.
// Connecting is one script (web/public/connect.sh), so the command, the website and the Mac app all do the same.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { client, flag, type Flags, NoteError, type NoteIo } from './notes';

/** Where the script comes from. It is run, so only eavesy.com or a server on this computer will do. */
function site(env: NoteIo['env']): string {
  const url = env.EAVESY_SITE_URL || 'https://eavesy.com';
  if (url !== 'https://eavesy.com' && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) throw new NoteError(`EAVESY_SITE_URL must be https://eavesy.com or localhost: ${url}`, 2);
  return url;
}

/** The key connecting this computer left for the command line. */
export function savedKey(env: NoteIo['env']): string | undefined {
  try {
    return readFileSync(join(env.HOME || homedir(), '.config/eavesy/key'), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function runConnect(flags: Flags, io: NoteIo): Promise<number> {
  const response = await (io.fetch ?? fetch)(`${site(io.env)}/connect.sh`).catch(() => null);
  const script = response?.ok ? await response.text() : '';
  if (!script.startsWith('#!/bin/sh')) throw new NoteError('Could not get the connect script from eavesy.com. Check the connection and try again.');
  const name = flag(flags, 'name');
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-s', '--', ...(name ? ['--name', name] : []), ...(flags.remove === true ? ['--remove'] : [])], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
    child.stdin.end(script);
  });
}

interface Me {
  email: string | null;
  connection: { name: string; computer?: string; access: string[] };
  computers?: { name: string; connected: boolean; last_used: string | null; agents: string[] }[];
}

export async function runStatus(flags: Flags, io: NoteIo): Promise<number> {
  if (!io.env.EAVESY_API_KEY?.trim()) {
    io.err('This computer is not connected to Eavesy. Run `eavesy connect`.\n');
    return 1;
  }
  const me = await client(io, 'Checking the connection')<Me>('GET', '/me');
  if (flags.json === true) {
    io.out(`${JSON.stringify(me, null, 2)}\n`);
    return 0;
  }
  io.out(`Connected${me.email ? ` as ${me.email}` : ''}, through "${me.connection.name}"${me.connection.access.includes('write') ? '' : ' (read only)'}.\n`);
  if (me.computers?.length) {
    io.out(`\nComputers:\n${me.computers.map((one) => `  ${one.name}${one.name === me.connection.computer ? ' (this one)' : ''}  ${one.connected ? `connected: ${one.agents.join(', ')}` : 'not connected'}${one.last_used ? `, last used ${one.last_used.slice(0, 16).replace('T', ' ')} UTC` : ''}\n`).join('')}`);
  }
  return 0;
}
