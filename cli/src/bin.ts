#!/usr/bin/env node
// Entry for the Node bundle (`bun run build` → dist/eavesy.js).
import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { savedKey } from './computer';
import { run } from './main';

// `eavesy … | head` closes the pipe early, which is not a failure.
process.stdout.on('error', (error: NodeJS.ErrnoException) => process.exit(error.code === 'EPIPE' ? 0 : 1));

/** A note's limit on the server (1 MB). */
const MAX_STDIN_BYTES = 1024 * 1024;

const ownKey = process.env.EAVESY_API_KEY?.trim();
const key = ownKey || savedKey(process.env);

run(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: { ...process.env, ...(key ? { EAVESY_API_KEY: key } : {}) },
  cwd: process.cwd(),
  // The key `eavesy connect` saved already says which computer this is, by the name the user gave it.
  hostname: ownKey ? hostname() : undefined,
  self: process.argv[1],
  gitRemote: (cwd) =>
    new Promise((resolve) => {
      execFile('git', ['remote', 'get-url', 'origin'], { cwd, timeout: 500 }, (error, stdout) => resolve(error ? undefined : stdout));
    }),
  // Only what was piped in: a terminal is never waited on. Capped at the server's note limit.
  readStdin: async () => {
    if (process.stdin.isTTY) return undefined;
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      text += chunk;
      if (Buffer.byteLength(text) > MAX_STDIN_BYTES) {
        process.stdin.destroy();
        throw new Error(`the piped text is over ${MAX_STDIN_BYTES / 1024 / 1024} MB, the most a note can hold`);
      }
    }
    return text;
  },
}).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`eavesy: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
