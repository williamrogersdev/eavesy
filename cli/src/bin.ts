#!/usr/bin/env node
// Entry for the Node bundle (`bun run build` → dist/eavesy.js).
import { run } from './main';

run(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  cwd: process.cwd(),
  // Only what was piped in: a terminal is never waited on.
  readStdin: async () => {
    if (process.stdin.isTTY) return undefined;
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) text += chunk;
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
