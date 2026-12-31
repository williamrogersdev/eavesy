#!/usr/bin/env bun
// Connects this computer the way a person does, with the real agents, and checks what they can then do:
//
//   bun scripts/connect-test/run.ts
//
// The site and the MCP server run here, on a database of their own test user. Every home folder is a
// throwaway. The models are played by model.ts, so no account or key is needed. See docs/connect-computer.md.
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startModel } from './model';

const repo = join(import.meta.dir, '../..');
const root = mkdtempSync(join(tmpdir(), 'eavesy-connect-test-'));
const SITE = 'http://localhost:4180';
const MCP = 'http://localhost:4181';
// Claude Code takes a connection only from a person's terminal, never from an agent's own session. So an
// agent that runs this tries the rest here, and CI tries all of it.
const withClaude = !process.env.CLAUDECODE;
const AGENTS = [...(withClaude ? ['@anthropic-ai/claude-code'] : []), '@openai/codex', '@google/gemini-cli'];
const model = startModel();
const running: Bun.Subprocess[] = [];
const failures: string[] = [];

function check(what: string, ok: boolean, seen = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) return;
  failures.push(what);
  if (seen) console.log(seen.trim().split('\n').slice(-40).map((line) => `     ${line.slice(0, 1500)}`).join('\n'));
}

async function run(command: string[], options: { cwd?: string; env?: Record<string, string>; stdin?: string; seconds?: number } = {}) {
  const child = Bun.spawn(command, {
    cwd: options.cwd ?? repo,
    env: options.env ?? process.env,
    stdin: options.stdin === undefined ? 'ignore' : new Blob([options.stdin]),
    stdout: 'pipe', stderr: 'pipe',
    timeout: (options.seconds ?? 120) * 1000,
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, all: `${out}\n${err}`, code };
}

function serve(name: string, command: string[], cwd: string, env: Record<string, string> = {}) {
  running.push(Bun.spawn(command, { cwd, env: { ...process.env, ...env }, stdin: 'ignore', stdout: Bun.file(join(root, `${name}.log`)), stderr: Bun.file(join(root, `${name}.err`)) }));
}
async function up(name: string, url: string) {
  for (let i = 0; i < 120; i++) {
    if (await fetch(url).then((response) => response.status < 500, () => false)) return;
    await Bun.sleep(1000);
  }
  throw new Error(`${name} did not start:\n${readFileSync(join(root, `${name}.err`), 'utf8').slice(-3000)}`);
}

/** A computer: its own home folder, and only the agents it has. */
function computer(name: string, bin: string[]) {
  const home = join(root, name);
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {
    HOME: home, TERM: 'dumb', LANG: 'en_US.UTF-8', PATH: [...bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    EAVESY_SITE_URL: SITE, EAVESY_MCP_URL: MCP, EAVESY_API_URL: `${MCP}/v1`, EAVESY_NO_BROWSER: '1',
    ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'sk-ant-test', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', FAKE_KEY: 'test',
  };
  const file = (path: string) => {
    try { return readFileSync(join(home, path), 'utf8'); } catch { return ''; }
  };
  return { name, home, env, file, sh: (script: string, seconds?: number) => run(['sh', '-c', script], { cwd: home, env, seconds }) };
}
type Computer = ReturnType<typeof computer>;

const browser = await chromium.launch({ channel: 'chrome' });
const context = await browser.newContext();
await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: SITE }]);
const page = await context.newPage();
page.setDefaultTimeout(30_000);

/** Runs the command from the help page and presses Allow. */
async function connect(on: Computer) {
  const child = Bun.spawn(['sh', '-c', `curl -fsSL ${SITE}/connect.sh | sh`], { cwd: on.home, env: on.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 180_000 });
  const err = new Response(child.stderr).text();
  let out = '';
  let pressed: Promise<void> | undefined;
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    out += decoder.decode(chunk, { stream: true });
    const url = /https?:\/\/\S+\/connect\/computer\?code=\S+/.exec(out)?.[0];
    if (url && !pressed) {
      pressed = (async () => {
        await page.goto(url, { waitUntil: 'networkidle' });
        await page.getByLabel('Name').fill(on.name);
        await page.getByRole('button', { name: 'Allow' }).click();
        await page.getByRole('heading', { name: `${on.name} is connected` }).waitFor();
      })();
      pressed.catch(() => {});
    }
  }
  const code = await child.exited;
  const page_ = await (pressed ?? Promise.reject(new Error('no page to press Allow on'))).then(() => '', (error: unknown) => String(error));
  return { code, page: page_, all: `${out}\n${await err}\n${page_}` };
}

async function listed(name: string) {
  await page.goto(`${SITE}/app/agents`, { waitUntil: 'networkidle' });
  return page.getByRole('list', { name: 'Computers' }).getByRole('listitem').filter({ hasText: name }).innerText();
}

const since = (start: number, app: 'claude' | 'codex') => model.asked.slice(start).filter((one) => one.app === app).map((one) => one.body);

try {
  // The agents, as published today: a new version that breaks this is what the test is for.
  const agents = join(root, 'agents');
  const installed = await run(['npm', 'install', '--prefix', agents, '--no-audit', '--no-fund', ...AGENTS], { seconds: 300 });
  check('the agents install', installed.code === 0, installed.all);

  const migrated = await run(['bunx', 'wrangler', 'd1', 'migrations', 'apply', 'eavesy', '--local', '--persist-to', join(root, 'state')], { cwd: join(repo, 'web'), env: { ...process.env, CI: '1' } as Record<string, string> });
  check('the database is made', migrated.code === 0, migrated.all);
  serve('site', ['bun', 'run', 'dev', '--port', '4180', '--strictPort'], join(repo, 'web'), { EAVESY_LOCAL_TEST: '1', EAVESY_LOCAL_STATE: join(root, 'state') });
  serve('mcp', ['bunx', 'wrangler', 'dev', '--local', '--port', '4181', '--inspector-port', '0', '--persist-to', join(root, 'state')], join(repo, 'workers/mcp'), { CI: '1' });
  await Promise.all([up('site', `${SITE}/connect.sh`), up('mcp', MCP)]);

  const bin = join(agents, 'node_modules/.bin');
  // Node alone: the folder it is in may hold agents of this machine's own.
  const node = join(root, 'node');
  mkdirSync(node);
  symlinkSync(Bun.which('node')!, join(node, 'node'));
  const mini = computer('Test Mini', [bin, node]);
  const laptop = computer('Test Laptop', [node]);
  mkdirSync(join(mini.home, '.cursor'));
  mkdirSync(join(laptop.home, '.codex'));

  const first = await connect(mini);
  check('the command ends well after one Allow', first.code === 0 && !first.page, first.all);
  for (const app of [...(withClaude ? ['Claude Code'] : []), 'Codex', 'Gemini CLI', 'Cursor', 'The eavesy command']) check(`${app} is set up`, first.all.includes(`✓ ${app}`), first.all);
  const second = await connect(laptop);
  check('a second computer connects', second.code === 0 && !second.page, second.all);
  check('the page lists the first computer as connected', /Connected/.test(await listed('Test Mini')) && !/Not connected/.test(await listed('Test Mini')));

  // Each agent's own word for it.
  if (withClaude) {
    const get = await mini.sh('claude mcp get eavesy');
    check('Claude Code says it is connected', /Connected/.test(get.all), get.all);
  } else console.log('skip Claude Code: run this outside Claude Code, or in CI, to include it');
  const codexList = await mini.sh('codex mcp list');
  check('Codex lists it', /eavesy/.test(codexList.all), codexList.all);
  const geminiList = await mini.sh('GEMINI_API_KEY=test GEMINI_CLI_TRUST_WORKSPACE=true gemini mcp list');
  check('Gemini CLI says it is connected', /eavesy.*Connected/s.test(geminiList.all), geminiList.all);
  check('Cursor has its key', /Bearer nt_[0-9a-f]{64}/.test(mini.file('.cursor/mcp.json')));

  const eavesy = '"$HOME/.local/bin/eavesy"';
  const fake = `-c model_provider=fake -c 'model_providers.fake={name="fake",base_url="${model.url}/v1",env_key="FAKE_KEY",wire_api="responses"}'`;
  const runs = {
    claude: (say: string) => `claude -p '${say}' --allowedTools mcp__eavesy__check_in`,
    codex: (say: string) => `codex exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust ${fake} '${say}'`,
  };
  for (const [app, name] of [['claude', 'Claude Code'], ['codex', 'Codex']] as const) {
    if (app === 'claude' && !withClaude) continue;
    // It has to have been there once to be written to.
    const hello = await mini.sh(runs[app]('hello'), 180);
    check(`${name} runs`, hello.code === 0, hello.all);
    const word = `orchid-${app}-${Math.floor(Math.random() * 1e6)}`;
    const sent = await laptop.sh(`${eavesy} agents send --as Tester --to '${name}' 'The word is ${word}'`);
    check(`a message goes from the laptop to ${name}`, sent.code === 0 && /Sent to .*Test Mini/.test(sent.all), sent.all);
    const start = model.asked.length;
    const ran = await mini.sh(runs[app]('carry on with something unrelated'), 180);
    const bodies = since(start, app);
    check(`${name} gets the message with its next prompt`, bodies[0]?.includes(word) === true, `${ran.all}\n${bodies[0] ?? 'nothing was sent to the model'}`);
    check(`${name} can use Eavesy's tools`, bodies.some((body) => body.includes('mcp__eavesy')), ran.all);
    const last = bodies.at(-1) ?? '';
    check(`${name}'s check_in answers`, /you[\\"]+:[\\"]+[^"\\]*Test Mini/.test(last), `${ran.all}\n${last.slice(-3000)}`);
  }
  const seen = await laptop.sh(`${eavesy} agents check-in --as Tester`);
  check('the laptop sees the agents on the first computer', (!withClaude || /Claude Code.*Test Mini/.test(seen.out)) && /Codex.*Test Mini/.test(seen.out), seen.all);

  const again = await connect(mini);
  check('running it again repairs, and keeps one entry', again.code === 0 && (mini.file('.codex/hooks.json').match(/agents hook/g) ?? []).length === 2 && (!withClaude || (mini.file('.claude/settings.json').match(/agents hook/g) ?? []).length === 2), again.all);
  const gone = await mini.sh(`curl -fsSL ${SITE}/connect.sh | sh -s -- --remove`);
  const left = ['.claude.json', '.claude/settings.json', '.claude/CLAUDE.md', '.codex/config.toml', '.codex/hooks.json', '.codex/AGENTS.md', '.gemini/settings.json', '.gemini/GEMINI.md', '.cursor/mcp.json'].filter((path) => /nt_|agents hook|Eavesy connect/.test(mini.file(path)));
  check('removing it leaves nothing behind', gone.code === 0 && !left.length, `${gone.all}\n${left.join('\n')}`);
  check('the page then says not connected', /Not connected/.test(await listed('Test Mini')));
} catch (error) {
  check('the test ran to its end', false, error instanceof Error ? error.stack : String(error));
} finally {
  if (failures.length && process.env.CONNECT_TEST_LOGS) {
    mkdirSync(process.env.CONNECT_TEST_LOGS, { recursive: true });
    await page.screenshot({ path: join(process.env.CONNECT_TEST_LOGS, 'page.png') }).catch(() => {});
    for (const log of ['site.log', 'site.err', 'mcp.log', 'mcp.err']) writeFileSync(join(process.env.CONNECT_TEST_LOGS, log), await Bun.file(join(root, log)).text().catch(() => ''));
    writeFileSync(join(process.env.CONNECT_TEST_LOGS, 'model.json'), JSON.stringify(model.asked, null, 1));
  }
  await browser.close();
  for (const child of running) child.kill();
  await Promise.all(running.map((child) => child.exited));
  void model.stop();
  rmSync(root, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} failed.` : '\nAll passed.');
process.exit(failures.length ? 1 : 0);
