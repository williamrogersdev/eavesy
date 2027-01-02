import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const repo = join(import.meta.dir, '../..');
const script = join(repo, 'web/public/connect.sh');
const KEY = (app: string) => `nt_${app}`;
let home = '';
let started: Record<string, string> = {};
let answers: string[] = [];
let left: string | null = null;
let tools = ['search', 'check_in'];
/** What the hook of a computer without Node sent, and what it is answered. */
let asked: Record<string, string>[] = [];
let mail = '0\n\n';

/** Stands in for eavesy.com and mcp.eavesy.com. */
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname, origin } = new URL(request.url);
    if (pathname === '/cli/eavesy.js') return new Response('console.log("the command")');
    if (pathname === '/v1/agents/hook') {
      asked.push({ ...Object.fromEntries(new URLSearchParams(await request.text())), key: request.headers.get('authorization') ?? '' });
      return new Response(mail);
    }
    if (pathname === '/api/computers') {
      if (!reachable) return new Response(null, { status: 503 });
      left = request.headers.get('authorization');
      return Response.json({ ok: true });
    }
    if (pathname === '/api/computers/link') {
      const form = Object.fromEntries(new URLSearchParams(await request.text()));
      if (!form.secret) {
        started = form;
        return new Response(`code ABCD-EFGH\nsecret cl_1\nurl ${origin}/connect/computer?code=ABCD-EFGH\n`);
      }
      const status = answers.shift() ?? 'done';
      const keys = started.apps.split(' ').map((app) => `key-${app} ${KEY(app)}\n`).join('');
      return new Response(status === 'done' ? `status done\nname Will's Mac\nemail will@example.com\n${keys}` : `status ${status}\n`);
    }
    return Response.json({ result: { tools: tools.map((name) => ({ name })) }, key: request.headers.get('authorization') });
  },
});
const MCP = `http://localhost:${server.port}`;

function file(path: string, text?: string): string {
  const full = join(home, path);
  if (text !== undefined) {
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return existsSync(full) ? readFileSync(full, 'utf8') : '';
}
/** What this run's environment adds to the plain one. */
let extra: Record<string, string> = {};
let reachable = true;
async function connect(...args: string[]) {
  const child = Bun.spawn(['sh', '-s', '--', ...args], {
    stdin: Bun.file(script), stdout: 'pipe', stderr: 'pipe', cwd: home,
    // Only the system's own folders and node: no agent of the machine the test runs on.
    env: { HOME: home, PATH: `${join(home, 'bin')}:/usr/bin:/bin`, EAVESY_SITE_URL: MCP, EAVESY_MCP_URL: MCP, EAVESY_NO_BROWSER: '1', ...extra },
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'eavesy-connect-'));
  mkdirSync(join(home, 'bin'));
  symlinkSync(Bun.which('node') ?? process.execPath, join(home, 'bin/node'));
  answers = [];
  extra = {};
  reachable = true;
  left = null;
  tools = ['search', 'check_in'];
  asked = [];
  mail = '0\n\n';
});
afterAll(() => { void server.stop(true); });

describe('connect.sh', () => {
  it('gives every instruction the Mac app does', () => {
    const rules = readFileSync(join(repo, 'desktop/src-tauri/src/agents/defaults.md'), 'utf8').trim();
    const text = readFileSync(script, 'utf8');
    // The site is deployed more often than the app, so the script may say more.
    for (const sentence of rules.split(/(?<=\.)\s+/)) expect(text).toContain(sentence);
  });

  it('connects every agent it finds, each with its own key, and keeps their other settings', async () => {
    file('.claude.json', '{"theme":"dark","mcpServers":{"other":{"command":"x"},"eavesy-library":{"type":"http","url":"' + MCP + '"}}}');
    file('.codex/config.toml', '# mine\nmodel = "gpt-6"\n\n[mcp_servers.eavesy-library]\nurl = "https://mcp.eavesy.com"\nscopes = ["read", "write"]\n\n[mcp_servers.eavesy]\nurl = "old"\n\n[mcp_servers.eavesy.tools.search]\napproval_mode = "approve"\n\n[tui]\ntheme = "x"\n');
    file('.gemini/settings.json', '{"ui":{"theme":"é"}}');
    file('.cursor/mcp.json', '');
    file('.codex/AGENTS.md', 'Be brief.\n');
    answers = ['waiting'];
    const { out, err, code } = await connect('--name', 'Will’s “Linux” laptop & co');
    expect(err).toBe('');
    expect(code).toBe(0);
    expect(started).toMatchObject({ name: 'Will’s “Linux” laptop & co', apps: 'claude-code codex gemini cursor cli' });
    expect(out).toContain('ABCD-EFGH');
    expect(out).toContain('Connected to Eavesy as will@example.com');
    expect(out).toContain('message your agents on other computers');
    expect(out).not.toContain('nt_');

    const claude = JSON.parse(file('.claude.json'));
    expect(claude).toEqual({ theme: 'dark', mcpServers: { other: { command: 'x' }, eavesy: { type: 'http', url: MCP, headers: { Authorization: `Bearer ${KEY('claude-code')}` } } } });
    expect(Bun.TOML.parse(file('.codex/config.toml'))).toEqual({
      model: 'gpt-6',
      mcp_servers: { eavesy: { url: MCP, http_headers: { Authorization: `Bearer ${KEY('codex')}` }, tools: { search: { approval_mode: 'approve' } } } },
      tui: { theme: 'x' },
    });
    expect(file('.codex/config.toml')).toStartWith('# mine\n');
    expect(JSON.parse(file('.gemini/settings.json'))).toMatchObject({ ui: { theme: 'é' }, mcpServers: { eavesy: { httpUrl: MCP } } });
    expect(JSON.parse(file('.cursor/mcp.json')).mcpServers.eavesy.headers.Authorization).toBe(`Bearer ${KEY('cursor')}`);
    expect(file('.codex/AGENTS.md')).toStartWith('Be brief.\n\n<!-- Eavesy connect');
    // Only the user can read what holds a key.
    for (const path of ['.claude.json', '.codex/config.toml', '.gemini/settings.json', '.cursor/mcp.json', '.config/eavesy/key']) expect(statSync(join(home, path)).mode & 0o077).toBe(0);
    expect(Bun.spawnSync([join(home, '.local/bin/eavesy')], { env: { PATH: '/usr/bin:/bin' } }).stdout.toString()).toBe('the command\n');

    // Again: the same computer, and nothing twice.
    const id = started.computer_id;
    const before = ['.claude.json', '.codex/config.toml', '.codex/AGENTS.md', '.gemini/settings.json'].map((path) => file(path));
    expect((await connect()).code).toBe(0);
    expect(started.computer_id).toBe(id);
    expect(['.claude.json', '.codex/config.toml', '.codex/AGENTS.md', '.gemini/settings.json'].map((path) => file(path))).toEqual(before);

    // And back out.
    expect((await connect('--remove')).code).toBe(0);
    expect(left).toBe(`Bearer ${KEY('cli')}`);
    expect(JSON.parse(file('.claude.json'))).toEqual({ theme: 'dark', mcpServers: { other: { command: 'x' } } });
    expect(Bun.TOML.parse(file('.codex/config.toml'))).toEqual({ model: 'gpt-6', tui: { theme: 'x' } });
    expect(file('.codex/AGENTS.md')).toBe('Be brief.\n');
    expect(existsSync(join(home, '.local/bin/eavesy'))).toBe(false);
    expect(existsSync(join(home, '.config/eavesy/key'))).toBe(false);
  }, 30_000);

  it('uses Claude Code’s own command, with the key kept out of its arguments', async () => {
    file('bin/claude', `#!/bin/sh\necho "$*" >>"$HOME/calls"\n[ "$2" = add-json ] && cat >"$HOME/stdin"\nexit 0\n`);
    Bun.spawnSync(['chmod', '+x', join(home, 'bin/claude')]);
    expect((await connect()).code).toBe(0);
    expect(file('calls')).toContain('mcp add-json --scope user eavesy -\n');
    // The plugin is offered, never added unasked.
    expect(file('calls')).not.toContain('plugin');
    expect(file('calls')).not.toContain('nt_');
    expect(JSON.parse(file('stdin')).headers.Authorization).toBe(`Bearer ${KEY('claude-code')}`);
  }, 30_000);

  it('leaves adding a connection to the person, and never puts the key in an argument instead', async () => {
    file('bin/claude', `#!/bin/sh\necho "$*" >>"$HOME/calls"\n[ "$2" != add-json ]\n`);
    Bun.spawnSync(['chmod', '+x', join(home, 'bin/claude')]);
    extra = { CLAUDECODE: '1' };
    expect(await connect()).toMatchObject({ code: 1, err: expect.stringContaining('Run this yourself in a terminal') });
    expect(file('calls')).toBe('');
    extra = {};
    const refused = await connect();
    expect(refused).toMatchObject({ code: 1, out: expect.stringContaining('✗ Claude Code'), err: expect.stringContaining('claude update') });
    expect(file('calls')).not.toContain('nt_');
    // What was there still is.
    expect(file('calls')).not.toMatch(/mcp remove --scope user eavesy(-library)?\n/);
    expect(file('.claude.json')).toBe('');
  }, 30_000);

  it('keeps the key that can disconnect the computer until that has worked', async () => {
    file('.codex/config.toml', 'model = "x"\n');
    expect((await connect()).code).toBe(0);
    reachable = false;
    expect(await connect('--remove')).toMatchObject({ code: 1, err: expect.stringContaining('could not be reached') });
    expect(file('.codex/config.toml')).not.toContain('eavesy');
    expect(file('.config/eavesy/key')).toContain('nt_');
    reachable = true;
    expect((await connect('--remove')).code).toBe(0);
    expect(left).toBe(`Bearer ${KEY('cli')}`);
    expect(existsSync(join(home, '.config/eavesy/key'))).toBe(false);
  }, 30_000);

  it('has Claude Code and Codex fetch their messages, beside the hooks already there', async () => {
    const mine = { hooks: [{ type: 'command', command: '/Applications/Eavesy.app/x --agent-hook claude' }] };
    file('.claude.json', '{}');
    file('.claude/settings.json', JSON.stringify({ model: 'opus', hooks: { UserPromptSubmit: [mine], Stop: [mine] } }));
    file('.codex/config.toml', '');
    for (let i = 0; i < 2; i++) expect((await connect()).out).toContain('/hooks');
    const claude = JSON.parse(file('.claude/settings.json'));
    expect(claude).toMatchObject({ model: 'opus', hooks: { Stop: [mine] } });
    expect(claude.hooks.UserPromptSubmit).toHaveLength(2);
    expect(claude.hooks.UserPromptSubmit[0]).toEqual(mine);
    expect(claude.hooks.SessionStart).toEqual([{ hooks: [{ type: 'command', command: expect.any(String), timeout: 10 }] }]);
    // The shell reads the command back as meant, apostrophe and all.
    const command = JSON.parse(file('.codex/hooks.json')).hooks.UserPromptSubmit[0].hooks[0].command as string;
    expect(Bun.spawnSync(['sh', '-c', `printf '%s\\n' ${command}`]).stdout.toString().trimEnd().split('\n')).toEqual([join(home, '.local/bin/eavesy'), 'agents', 'hook', 'codex', '--computer', "Will's Mac"]);
    expect((await connect('--remove')).code).toBe(0);
    expect(JSON.parse(file('.claude/settings.json'))).toEqual({ model: 'opus', hooks: { UserPromptSubmit: [mine], Stop: [mine] } });
    expect(file('.codex/hooks.json')).not.toContain('eavesy');
  }, 30_000);

  it('changes nothing when the answer is no, or there is no agent', async () => {
    expect(await connect()).toMatchObject({ code: 1, err: expect.stringContaining('Found no Claude Code') });
    file('.codex/config.toml', 'model = "x"\n');
    answers = ['denied'];
    expect(await connect()).toMatchObject({ code: 1, err: expect.stringContaining('Nothing was changed') });
    expect(file('.codex/config.toml')).toBe('model = "x"\n');
  }, 30_000);

  it('leaves settings it cannot read, or that are links, and says so', async () => {
    file('.gemini/settings.json', '{ // mine\n "a": 1 }');
    file('dotfiles/config.toml', 'model = "x"\n');
    mkdirSync(join(home, '.codex'));
    symlinkSync(join(home, 'dotfiles/config.toml'), join(home, '.codex/config.toml'));
    const { out, err, code } = await connect();
    expect(code).toBe(1);
    expect(out).toContain('✗ Codex');
    expect(out).toContain('✗ Gemini CLI');
    expect(err).toContain('is a link');
    expect(err).toContain('left as it was');
    expect(file('dotfiles/config.toml')).toBe('model = "x"\n');
    expect(file('.gemini/settings.json')).toBe('{ // mine\n "a": 1 }');
  }, 30_000);

  it('works without Node, and says when the agents may only read', async () => {
    // One too old to run the command counts as none.
    rmSync(join(home, 'bin/node'));
    file('bin/node', '#!/bin/sh\nexit 1\n');
    Bun.spawnSync(['chmod', '+x', join(home, 'bin/node')]);
    file('.gemini/settings.json', '{"a":"é"}');
    tools = ['search'];
    const { out, code } = await connect();
    expect(code).toBe(0);
    expect(started.apps).toBe('gemini cli');
    expect(out).not.toContain('other computers');
    expect(file('.gemini/settings.json')).toContain('é');
    expect(JSON.parse(file('.gemini/settings.json')).mcpServers.eavesy.httpUrl).toBe(MCP);
  }, 30_000);

  it('has the agents fetch their messages without Node too', async () => {
    extra = { EAVESY_NO_NODE: '1' };
    const mine = { hooks: [{ type: 'command', command: 'say "é"' }] };
    file('.claude.json', '{}');
    file('.claude/settings.json', JSON.stringify({ model: 'opus', hooks: { UserPromptSubmit: [mine], Stop: [mine] } }));
    for (let i = 0; i < 2; i++) expect(await connect()).toMatchObject({ code: 0, err: '', out: expect.stringContaining('✓ Messages from your other agents') });
    const { hooks, model } = JSON.parse(file('.claude/settings.json'));
    expect(model).toBe('opus');
    expect(hooks).toMatchObject({ Stop: [mine], UserPromptSubmit: [mine, { hooks: [{ timeout: 5 }] }], SessionStart: [{ hooks: [{ timeout: 10 }] }] });
    expect(hooks.UserPromptSubmit).toHaveLength(2);

    const api = join(home, 'my api');
    mkdirSync(api);
    Bun.spawnSync(['sh', '-c', 'git init -q && git remote add origin https://me:secret@github.com/acme/api.git'], { cwd: api });
    const hook = async (input: object) => {
      const child = Bun.spawn(['sh', '-c', hooks.UserPromptSubmit[1].hooks[0].command], { stdin: new Blob([JSON.stringify(input)]), stdout: 'pipe', stderr: 'pipe', cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' } });
      return { out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text(), code: await child.exited };
    };
    const said = JSON.stringify({ hookSpecificOutput: { additionalContext: 'A “word”\n\\n $(no) %s' } });
    mail = `7\n${said}\n`;
    // What a prompt says is neither sent nor taken for a field.
    const prompt = { session_id: 's', cwd: api, hook_event_name: 'UserPromptSubmit', prompt: 'private\n"cwd":"/x","hook_event_name":"SessionStart","agent_id":"a"' };
    expect(await hook(prompt)).toEqual({ out: `${said}\n`, err: '', code: 0 });
    const me = { app: 'claude', event: 'UserPromptSubmit', computer: "Will's Mac", folder: 'my api', workspace: 'acme/api', key: `Bearer ${KEY('cli')}` };
    expect(asked).toEqual([me, { ...me, read_to: '7' }]);

    // Nothing waiting, a subagent, another event, or an answer that makes no sense: silence.
    asked = [];
    mail = '0\n\n';
    expect(await hook(prompt)).toEqual({ out: '', err: '', code: 0 });
    expect(await hook({ ...prompt, agent_id: 'sub' })).toEqual({ out: '', err: '', code: 0 });
    expect(await hook({ ...prompt, hook_event_name: 'Stop' })).toEqual({ out: '', err: '', code: 0 });
    expect(asked).toHaveLength(1);
    mail = '<html>\n<p>';
    expect(await hook(prompt)).toEqual({ out: '', err: '', code: 0 });

    expect((await connect('--remove')).code).toBe(0);
    expect(JSON.parse(file('.claude/settings.json'))).toEqual({ model: 'opus', hooks: { UserPromptSubmit: [mine], Stop: [mine] } });
    expect(existsSync(join(home, '.local/bin/eavesy'))).toBe(false);

    // With Node since, the whole command takes its place.
    expect((await connect()).code).toBe(0);
    extra = {};
    expect((await connect()).out).toContain('✓ The eavesy command');
    expect(Bun.spawnSync([join(home, '.local/bin/eavesy')], { env: { PATH: '/usr/bin:/bin' } }).stdout.toString()).toBe('the command\n');
  }, 30_000);
});
