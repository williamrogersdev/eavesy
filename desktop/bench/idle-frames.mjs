// How much CPU a launcher page burns while it sits idle, in Playwright's
// WebKit (the engine the Mac app's webviews use). Serves the built
// frontend-shell through page.route, so no dev server is needed.
//   cd desktop/launcher-ui && bun run build && cd ../..
//   node desktop/bench/idle-frames.mjs [page.html] [seconds]
// Prints the CPU seconds the browser's processes used over the window, and
// how many animation frames the page asked for.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const requireWeb = createRequire(new URL('../../web/package.json', import.meta.url));
const { webkit } = requireWeb('@playwright/test');
const root = fileURLToPath(new URL('../src-tauri/frontend-shell/', import.meta.url));
const file = process.argv[2] ?? 'hud.html';
const seconds = Number(process.argv[3] ?? 20);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

// Playwright's WebKit processes: the browser, and the XPC services
// (WebContent, GPU, Networking) launchd starts for it.
function webkitProcs() {
  return execFileSync('ps', ['-axo', 'pid=,time=,command='], { encoding: 'utf8' }).trim().split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/)).filter((m) => m && m[3].includes('ms-playwright/webkit'))
    .map(([, pid, time]) => ({ pid: +pid, secs: time.split(':').reduce((acc, part) => acc * 60 + parseFloat(part), 0) }));
}
const ours = new Set();
const cpu = () => webkitProcs().filter((p) => ours.has(p.pid)).reduce((sum, p) => sum + p.secs, 0);
const before_ = new Set(webkitProcs().map((p) => p.pid));

const server = await webkit.launchServer({ headless: true });
const browser = await webkit.connect(server.wsEndpoint());
try {
  const page = await browser.newPage({ viewport: { width: 548, height: 120 } });
  await page.route('http://eavesy.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    try { await route.fulfill({ body: await readFile(join(root, path)), contentType: types[extname(path)] ?? 'application/octet-stream' }); }
    catch { await route.fulfill({ status: 404, body: '' }); }
  });
  await page.goto(`http://eavesy.test/${file}`);
  await page.waitForTimeout(3000);
  const animations = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => a.animationName ?? a.constructor.name));
  for (const p of webkitProcs()) if (!before_.has(p.pid)) ours.add(p.pid);
  const start = cpu();
  await page.waitForTimeout(seconds * 1000);
  const used = cpu() - start;
  console.log(JSON.stringify({ page: file, seconds, cpuSeconds: +used.toFixed(2), cpuPercent: +((used / seconds) * 100).toFixed(2), processes: ours.size, runningAnimations: animations }));
} finally {
  await browser.close();
  await server.close();
}
