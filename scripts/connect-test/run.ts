#!/usr/bin/env bun
// Connects this computer the way a person does, with the real agents, and checks what they can then do:
//
//   bun scripts/connect-test/run.ts
//
// With --app and a debug Eavesy.app, it presses "Connect this Mac" in the app instead. That uses this
// Mac's own home folder, Terminal and agents, so it runs only in CI.
//
// The site and the MCP server run here, on a database of their own test user. Every home folder is a
// throwaway. The models are played by model.ts, so no account or key is needed. See docs/connect-computer.md.
import { chromium } from '../../web/node_modules/@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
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
const appAt = process.argv.indexOf('--app');
const app = appAt > 0 ? process.argv[appAt + 1] : undefined;
if (app && !(process.env.CI && process.platform === 'darwin')) throw new Error('--app changes the home folder of the Mac it runs on, so it runs only in CI.');
const nodeAt = Bun.which('node');
if (!nodeAt) throw new Error('This needs Node.');
for (const url of [SITE, MCP]) {
  if (await fetch(url).then(() => true, () => false)) throw new Error(`Something else already runs at ${url}. Stop it first.`);
}
const model = startModel();
const PROMPT = 'carry on with something unrelated';
const LINK = /https?:\/\/\S+\/connect\/computer\?code=\S+/;
const running: Bun.Subprocess[] = [];
const failures: string[] = [];

function check(what: string, ok: boolean, seen = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) return;
  failures.push(what);
  if (seen) console.log(seen.trim().split('\n').slice(-150).map((line) => `     ${line.slice(0, 600)}`).join('\n'));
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
  running.push(Bun.spawn(command, { cwd, detached: true, env: { ...process.env, ...env }, stdin: 'ignore', stdout: Bun.file(join(root, `${name}.log`)), stderr: Bun.file(join(root, `${name}.err`)) }));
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
    const url = LINK.exec(out)?.[0];
    if (url && !pressed) {
      pressed = allow(url, on.name);
      pressed.catch(() => {});
    }
  }
  const code = await child.exited;
  const page_ = await (pressed ?? Promise.reject(new Error('no page to press Allow on'))).then(() => '', (error: unknown) => String(error));
  return { code, page: page_, all: `${out}\n${await err}\n${page_}` };
}

/** The site and the MCP server share one local database file, which fails now and then when both use it at once.
 *  An open page keeps asking the site, so none is left open. */
const leave = () => page.goto('about:blank');

/** Opens the page the script asked for and presses Allow. */
async function allow(url: string, name: string) {
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'Allow' }).click();
  await page.getByRole('heading', { name: `${name} is connected` }).waitFor();
  await leave();
}

async function listed(name: string) {
  await page.goto(`${SITE}/app/agents`, { waitUntil: 'networkidle' });
  const text = await page.getByRole('region', { name, exact: true }).innerText();
  await leave();
  return text;
}

/** What tools gave back, in a request to either model. */
function toolResults(body = '{}'): string {
  type Item = { type?: string; content?: unknown };
  const { messages = [], input = [] } = JSON.parse(body) as { messages?: Item[]; input?: Item[] };
  const items = [...input, ...messages.flatMap((message) => (Array.isArray(message.content) ? message.content as Item[] : []))];
  return items.filter((item) => item.type === 'tool_result' || item.type?.endsWith('_call_output')).map((item) => JSON.stringify(item)).join('\n');
}

const since = (start: number, app: 'claude' | 'codex') => model.asked.slice(start).filter((one) => one.app === app).map((one) => one.body);

async function throughCommand() {
  // The agents, as published today: a new version that breaks this is what the test is for.
  const agents = join(root, 'agents');
  const installed = await run(['npm', 'install', '--prefix', agents, '--no-audit', '--no-fund', ...AGENTS], { seconds: 300 });
  check('the agents install', installed.code === 0, installed.all);

  const bin = join(agents, 'node_modules/.bin');
  for (const agent of AGENTS) console.log(`     ${agent} ${(await Bun.file(join(agents, 'node_modules', agent, 'package.json')).json() as { version: string }).version}`);
  // Node alone: the folder it is in may hold agents of this machine's own.
  const node = join(root, 'node');
  mkdirSync(node);
  symlinkSync(nodeAt, join(node, 'node'));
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
    const ran = await mini.sh(runs[app](PROMPT), 180);
    const bodies = since(start, app);
    // The first request with the prompt in it: an app may ask for other things, such as a title.
    const prompted = bodies.find((body) => body.includes(PROMPT) && body.includes('mcp__eavesy'));
    check(`${name} gets the message with its next prompt`, prompted?.includes(word) === true, `${ran.all}\n${prompted ?? 'the prompt was not sent to the model'}`);
    const answer = toolResults(bodies.at(-1));
    check(`${name}'s check_in answers`, /you[\\"]+:[\\"]+[^"\\]*Test Mini/.test(answer), `${ran.all}\n${answer || 'no tool answered'}`);
  }
  const seen = await laptop.sh(`${eavesy} agents check-in --as Tester`);
  check('the laptop sees the agents on the first computer', (!withClaude || /Claude Code.*Test Mini/.test(seen.out)) && /Codex.*Test Mini/.test(seen.out), seen.all);

  // A computer without Node. Claude Code's own files are enough for it to be set up, so it is tried here too.
  const plain = computer('Test Plain', []);
  plain.env.EAVESY_NO_NODE = '1';
  mkdirSync(join(plain.home, '.codex'));
  writeFileSync(join(plain.home, '.claude.json'), '{}');
  const third = await connect(plain);
  check('a computer without Node connects, messages included', third.code === 0 && !third.page && third.all.includes('✓ Messages from your other agents'), third.all);
  for (const [path, name] of [['.claude/settings.json', 'Claude Code'], ['.codex/hooks.json', 'Codex']] as const) {
    let hooks: Record<string, { hooks: { command: string }[] }[]> = {};
    try { hooks = (JSON.parse(plain.file(path)) as { hooks: typeof hooks }).hooks; } catch { /* Said below. */ }
    const fire = (event: string) => run(['sh', '-c', hooks[event]?.[0].hooks[0].command ?? 'echo no hook'], { cwd: plain.home, env: plain.env, stdin: JSON.stringify({ hook_event_name: event, cwd: plain.home, prompt: PROMPT }) });
    const start = await fire('SessionStart');
    check(`${name}'s hook checks it in without Node`, /checked in as .*Test Plain/.test(start.out), `${start.all}\n${plain.file(path)}`);
    const word = `tulip-${Math.floor(Math.random() * 1e6)}`;
    await laptop.sh(`${eavesy} agents send --as Tester --to '${name} · Test Plain · Test Plain' 'The word is ${word}'`);
    const prompted = await fire('UserPromptSubmit');
    check(`${name}'s hook gives it a message without Node, once`, prompted.out.includes(word) && !(await fire('UserPromptSubmit')).out.includes(word), prompted.all);
  }

  const again = await connect(mini);
  check('running it again repairs, and keeps one entry', again.code === 0 && !again.page && (mini.file('.codex/config.toml').match(/\[mcp_servers\.eavesy\]/g) ?? []).length === 1 && (mini.file('.codex/hooks.json').match(/agents hook/g) ?? []).length === 2 && (!withClaude || (mini.file('.claude/settings.json').match(/agents hook/g) ?? []).length === 2), again.all);
  const gone = await mini.sh(`curl -fsSL ${SITE}/connect.sh | sh -s -- --remove`);
  const left = ['.claude.json', '.claude/settings.json', '.claude/CLAUDE.md', '.codex/config.toml', '.codex/hooks.json', '.codex/AGENTS.md', '.gemini/settings.json', '.gemini/GEMINI.md', '.cursor/mcp.json'].filter((path) => /nt_[0-9a-f]{64}|agents hook|Eavesy connect/.test(mini.file(path)))
    .concat((await mini.sh('ls .local/bin/eavesy; grep -rlE "nt_[0-9a-f]{64}" .config .local 2>/dev/null')).out.split('\n').filter(Boolean));
  check('removing it leaves nothing behind', gone.code === 0 && !left.length, `${gone.all}\n${left.join('\n')}`);
  // "Not connected" comes once its agents have been quiet for a while.
  const after = await listed('Test Mini');
  check('the page no longer says it is connected', !/\bConnected\b/.test(after), after);
}

/** Presses the button in the real app, which opens the real Terminal. */
async function throughApp(path: string) {
  const env = process.env as Record<string, string>;
  const sh = (script: string, seconds?: number) => run(['sh', '-c', script], { cwd: root, env, seconds });
  // Signed in as the test user, the way the app is after its own sign-in.
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  await page.goto(`${SITE}/app/agents`, { waitUntil: 'networkidle' });
  const signedIn = await run(['bunx', 'wrangler', 'd1', 'execute', 'eavesy', '--local', '--persist-to', join(root, 'state'), '--command',
    `insert into devices (id,user_id,name,platform,root_folder_path,last_seen_at,created_at) values ('dev_app','user_local_test','Test Mac','macos','/tmp',${now},${now});`
    + `insert into device_tokens (id,user_id,device_id,token_hash,name,created_at) values ('dtok_app','user_local_test','dev_app','${createHash('sha256').update(token).digest('hex')}','Test Mac',${now});`], { cwd: join(repo, 'web') });
  check('the app is signed in', signedIn.code === 0, signedIn.all);
  const press = join(root, 'press');
  const built = await run(['swiftc', '-O', join(import.meta.dir, 'press.swift'), '-o', press], { seconds: 180 });
  check('the button presser builds', built.code === 0, built.all);
  // GitHub's Macs allow this. Elsewhere it is System Settings, Privacy & Security, Accessibility.
  const allowed = await run([press, String(process.pid), '--text']);
  check('this Mac lets the test press buttons (Accessibility)', allowed.code === 0, allowed.all);
  if (allowed.code !== 0) return;

  // Terminal takes its settings from here, so the script it runs talks to this test's site.
  await sh(`launchctl setenv EAVESY_SITE_URL ${SITE}; launchctl setenv EAVESY_MCP_URL ${MCP}; launchctl setenv EAVESY_API_URL ${MCP}/v1`);
  const opened = await sh(`open --env EAVESY_API_BASE=${SITE} --env EAVESY_DEVICE_TOKEN=${token} --env EAVESY_NO_TELEMETRY=1 -a '${path}'`);
  await Bun.sleep(8000);
  const pid = (await sh(`pgrep -x eavesy | head -1`)).out.trim();
  check('the app opens', opened.code === 0 && pid !== '', opened.all);
  for (const label of ['Settings…', 'AI and agents', 'Connect this Mac']) {
    const pressed = await run([press, pid, label, '45'], { seconds: 90 });
    check(`"${label}" can be pressed`, pressed.code === 0, pressed.all);
  }

  const terminal = async () => {
    const window = (await sh('pgrep -x Terminal | head -1')).out.trim();
    return window ? (await run([press, window, '--text'], { seconds: 20 })).all : 'Terminal is not open.';
  };
  const shows = async (what: RegExp, seconds: number) => {
    let text = '';
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(1000)) {
      text = await terminal();
      if (what.test(text)) return { ok: true, text };
    }
    return { ok: false, text };
  };
  const link = await shows(/code=\S+/, 60);
  check('Terminal opens and shows the page to approve on', link.ok, link.text);
  if (!link.ok) return;
  // Terminal may break the link over two lines.
  await allow(/https?:\/\/\S+\/connect\/computer\?code=[A-Z0-9]{4}-?[A-Z0-9]{4}/.exec(link.text.replaceAll('\n', ''))![0], 'Test Mac');
  const ended = await shows(/You can close this window/, 90);
  check('Terminal says it is done', ended.ok, ended.text);
  for (const name of ['Claude Code', 'Codex', 'Gemini CLI', 'The eavesy command']) check(`${name} is set up from the app`, ended.text.includes(`✓ ${name}`), ended.text);
  const get = await sh('claude mcp get eavesy');
  check('Claude Code on this Mac says it is connected', /Connected/.test(get.all), get.all);
  const again = await run([press, pid, 'Connect again', '30'], { seconds: 60 });
  check('the app shows that it is connected', again.code === 0, again.all);
  check('the page lists this Mac as connected', !/Not connected/.test(await listed('Test Mac')));
}

try {
  const migrated = await run(['bunx', 'wrangler', 'd1', 'migrations', 'apply', 'eavesy', '--local', '--persist-to', join(root, 'state')], { cwd: join(repo, 'web'), env: { ...process.env, CI: '1' } as Record<string, string> });
  check('the database is made', migrated.code === 0, migrated.all);
  serve('site', ['bun', 'run', 'dev', '--port', '4180', '--strictPort'], join(repo, 'web'), { EAVESY_LOCAL_TEST: '1', EAVESY_LOCAL_STATE: join(root, 'state') });
  serve('mcp', ['bunx', 'wrangler', 'dev', '--local', '--port', '4181', '--inspector-port', '0', '--persist-to', join(root, 'state')], join(repo, 'workers/mcp'), { CI: '1' });
  await Promise.all([up('site', `${SITE}/connect.sh`), up('mcp', MCP)]);

  await (app ? throughApp(app) : throughCommand());
} catch (error) {
  check('the test ran to its end', false, error instanceof Error ? error.stack : String(error));
} finally {
  if (failures.length && process.env.CONNECT_TEST_LOGS) {
    mkdirSync(process.env.CONNECT_TEST_LOGS, { recursive: true });
    await page.screenshot({ path: join(process.env.CONNECT_TEST_LOGS, 'page.png') }).catch(() => {});
    for (const log of ['site.log', 'site.err', 'mcp.log', 'mcp.err']) writeFileSync(join(process.env.CONNECT_TEST_LOGS, log), await Bun.file(join(root, log)).text().catch(() => ''));
    if (app) await run(['screencapture', '-x', join(process.env.CONNECT_TEST_LOGS, 'screen.png')]);
    writeFileSync(join(process.env.CONNECT_TEST_LOGS, 'model.json'), JSON.stringify(model.asked, null, 1));
  }
  await browser.close();
  // Each is the head of its own group, which its helpers are in too.
  for (const child of running) {
    try { process.kill(-child.pid); } catch { /* It has ended. */ }
  }
  await Promise.all(running.map((child) => child.exited));
  void model.stop();
  rmSync(root, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} failed.` : '\nAll passed.');
process.exit(failures.length ? 1 : 0);
