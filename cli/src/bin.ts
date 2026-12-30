#!/usr/bin/env node
// Entry for the Node bundle (`bun run build` → dist/eavesy.js).
import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { run } from './main';

/** A note's limit on the server (1 MB). */
const MAX_STDIN_BYTES = 1024 * 1024;

run(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  cwd: process.cwd(),
  hostname: hostname(),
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
