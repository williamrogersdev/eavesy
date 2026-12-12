// Warm-cache timings after a real leaf edit. Keep the probe out of running builds.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cwd = join(import.meta.dir, '../web');
const scratch = mkdtempSync(join(cwd, 'node_modules', '.edit-benchmark-'));
const probe = join(scratch, 'probe.ts');
const project = join(scratch, 'tsconfig.json');
const runs = [
  ['node_modules/.bin/tsrs', '--noEmit'],
  ['bun', 'check', '-i'],
  ['node_modules/.bin/tsc', '--noEmit'],
];
function run(cmd: string[], invalid = false) {
  const start = performance.now();
  const proc = Bun.spawnSync([...cmd, '-p', project], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const elapsed = performance.now() - start;
  const result = proc.stdout.toString() + proc.stderr.toString();
  if (invalid ? proc.exitCode === 0 || !result.includes('2322') : proc.exitCode !== 0) {
    throw new Error(cmd.join(' ') + '\n' + result.slice(0, 800));
  }
  return Math.round(elapsed);
}
try {
  writeFileSync(project, JSON.stringify({ extends: '../../tsconfig.json', files: ['probe.ts'] }));
  for (const cmd of runs) {
    writeFileSync(probe, 'export const n: number = "invalid";');
    run(cmd, true);
    const times = [];
    for (let n = 0; n < 6; n++) {
      writeFileSync(probe, 'export const n: number = ' + n + ';');
      const ms = run(cmd);
      if (n) times.push(ms);
    }
    console.log(cmd.join(' '), times, 'median ms', [...times].sort((a,b) => a-b)[2]);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
