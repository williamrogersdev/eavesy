import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/main';

const ORIGIN = 'https://mcp.eavesy.com';

/** Answers each request from `routes` ("METHOD /path"), and keeps what was sent. */
async function cli(argv: string[], routes: Record<string, unknown>, cwd = '/work/acme-web') {
  const calls: { method: string; url: string; auth: string | null; body: unknown }[] = [];
  let out = '';
  let err = '';
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body ? new TextDecoder().decode(init.body as Uint8Array) : undefined;
    calls.push({ method, url: url.replace(ORIGIN, ''), auth: new Headers(init?.headers).get('authorization'), body });
    const answer = routes[`${method} ${url.replace(ORIGIN, '')}`];
    if (answer instanceof Response) return answer;
    return answer === undefined ? Response.json({ error: { message: 'no such route' } }, { status: 404 }) : Response.json(answer);
  }) as typeof fetch;
  const code = await run(argv, { out: (t) => (out += t), err: (t) => (err += t), env: { EAVESY_API_KEY: 'nt_good' }, cwd, fetch: fetcher, requestId: () => 'req-00000001' });
  return { code, out, err, calls };
}
const entry = { at: '2026-12-30T10:00:00.000Z', who: 'Codex', did: 'rewrote', project: 'Acme', note: { id: 'cap_1', title: 'Plan' }, earlier_version: 7 };

describe('eavesy vault', () => {
  test('shows projects, General and notes, or one project', async () => {
    const all = await cli(['vault'], { 'GET /v1/vault': { projects: [{ name: 'Acme', notes: 1 }], general: { notes: 2 }, notes: [{ id: 'cap_1', title: 'Plan', project: 'Acme', excerpt: '', updated_at: entry.at, files: 1 }], log: [entry] } });
    expect(all.out).toContain('Acme (1 note)');
    expect(all.out).toContain('General (2, no project yet)');
    expect(all.out).toContain('Codex rewrote "Plan" (cap_1)  [Acme]  earlier text: 7');
    const one = await cli(['vault', 'Acme', '--query', 'stripe'], { 'GET /v1/vault?project=Acme&q=stripe': { project: 'Acme', notes: [], log: [] } });
    expect(one).toMatchObject({ code: 0, err: '' });
  });

  test('reads the log, a note’s history and an earlier text', async () => {
    expect((await cli(['vault', 'log', 'Acme', '--limit', '1'], { 'GET /v1/vault/log?project=Acme&limit=1': { entries: [entry], next_before: 'T' } })).out).toContain('Older: --before T');
    expect((await cli(['vault', 'history', 'cap_1'], { 'GET /v1/vault/log?note_id=cap_1': { entries: [entry] } })).code).toBe(0);
    expect((await cli(['vault', 'history', 'cap_1', '7'], { 'GET /v1/vault/log?note_id=cap_1&version=7': { text: 'old text' } })).out).toBe('old text\n');
  });

  test('makes a project and shares it, and says when only the sharing was refused', async () => {
    const made = { 'POST /v1/projects': { name: 'Acme', created: true } };
    const shared = await cli(['vault', 'project', 'Acme', '--team'], { ...made, 'POST /v1/projects/share': { name: 'Acme', shared_with_team: true } });
    expect(shared.out).toBe('Made the project "Acme". Your whole team can work in it.\n');
    expect(shared.calls[1].body).toEqual({ project: 'Acme' });
    const refused = await cli(['vault', 'project', 'Acme', '--team'], { ...made, 'POST /v1/projects/share': Response.json({ error: { message: 'Not in a team.' } }, { status: 409 }) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('Made the project "Acme", but did not share it.');
    expect(refused.err).toContain('Not in a team.');
  });

  test('logs a line under the agent’s name with the folder as context', async () => {
    const did = await cli(['vault', 'did', 'Released', '1.2', '--as', 'Codex'], { 'POST /v1/vault/log': { logged: true, project: 'Acme' } });
    expect(did.out).toBe('Logged in Acme.\n');
    expect(did.calls[0].body).toEqual({ agent: 'Codex', text: 'Released 1.2', context: 'acme-web', request_id: 'req-00000001' });
  });

  test('attaches a file through its link, without the key, and only to Eavesy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eavesy-'));
    writeFileSync(join(dir, 'run.log'), 'all good');
    const link = (origin: string) => ({ 'POST /v1/notes/cap_1/files': { id: 'file_1', name: 'run.log', upload_url: `${origin}/files/file_1?sig=a` }, 'PUT /files/file_1?sig=a': { id: 'file_1' } });
    const sent = await cli(['vault', 'attach', 'cap_1', 'run.log'], link(ORIGIN), dir);
    expect(sent.out).toContain('Attached run.log (file_1) to cap_1');
    expect(sent.calls[1]).toMatchObject({ method: 'PUT', auth: null, body: 'all good' });
    const elsewhere = await cli(['vault', 'attach', 'cap_1', 'run.log'], link('https://evil.example'), dir);
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.calls).toHaveLength(1);
    expect((await cli(['vault', 'attach', 'cap_1', 'none.log'], {}, dir)).err).toContain('Could not read');
  });

  test('downloads a file into this folder under its last name only, and never over another', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eavesy-'));
    const routes = () => ({ 'GET /v1/files/file_1': new Response('bytes', { headers: { 'content-disposition': "attachment; filename*=UTF-8''..%2F..%2Fevil.txt" } }) });
    expect((await cli(['vault', 'fetch', 'file_1'], routes(), dir)).code).toBe(0);
    expect(readFileSync(join(dir, 'evil.txt'), 'utf8')).toBe('bytes');
    expect((await cli(['vault', 'fetch', 'file_1'], routes(), dir)).err).toContain('already there');
  });
});
