import { describe, expect, test } from 'bun:test';
import { run, type Io } from '../src/main';
import { apiUrl, DEFAULT_API_URL } from '../src/notes';

interface Call {
  method: string;
  path: string;
  auth: string | null;
  body: Record<string, unknown> | undefined;
}

/** A stand-in for the REST API: one key's notes, with the answers the real routes give. */
function fakeApi(
  options: { projects?: Record<string, string[]>; corruptReads?: boolean; appendAfterWrite?: string; dropReplies?: { count: number } } = {},
) {
  const calls: Call[] = [];
  // What the server answered each request_id with, as the real one keeps it.
  const answered = new Map<string, Record<string, unknown>>();
  const notes = new Map<string, { id: string; title: string; text: string; project: string | null; mine: boolean; updated: number }>();
  notes.set('cap_users', { id: 'cap_users', title: 'Mine', text: 'written by hand', project: null, mine: false, updated: 1 });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fail = (status: number, message: string) => json({ error: { code: 'error', message } }, status);
  const item = (note: NonNullable<ReturnType<typeof notes.get>>) => ({
    id: note.id,
    kind: 'note',
    title: note.title,
    project: note.project,
    created_at: '2026-12-15T10:00:00.000Z',
    updated_at: new Date(note.updated).toISOString(),
    url: `https://eavesy.com/app/captures/${note.id}`,
    ...(note.mine ? { saved_by: 'CLI key', saved_by_this_connection: true } : {}),
  });
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const path = url.pathname.replace(/^\/v1/, '') + url.search;
    calls.push({ method: init?.method ?? 'GET', path, auth: headers.get('authorization'), body });
    if (headers.get('authorization') !== 'Bearer nt_good') return fail(401, 'invalid token');
    if (init?.method === 'POST' && url.pathname.endsWith('/notes')) {
      const seen = typeof body?.request_id === 'string' ? answered.get(body.request_id) : undefined;
      if (seen) {
        if (options.dropReplies && options.dropReplies.count > 0) {
          options.dropReplies.count -= 1;
          throw new TypeError('connection reset');
        }
        return json({ ...seen, replayed: true }, 201);
      }
      const id = `cap_${notes.size}`;
      const text = String(body?.text);
      const matches = Object.entries(options.projects ?? {}).filter(([, words]) => words.some((word) => String(body?.context ?? '').toLowerCase().split(/[^a-z0-9-]+/).includes(word)));
      const project = typeof body?.project === 'string' ? body.project : matches.length === 1 ? matches[0][0] : null;
      notes.set(id, { id, title: String(body?.title ?? text.split('\n')[0]), text, project, mine: true, updated: 1000 });
      const saved = {
          ...item(notes.get(id)!),
          ...(body?.project ? {} : matches.length === 1 ? { project_from_context: true, project_matched_on: matches[0][1][0] } : {}),
          ...(body?.project ? {} : matches.length > 1 ? { project_candidates: matches.map(([name, words]) => ({ project: name, matched_on: words[0] })) } : {}),
      };
      if (typeof body?.request_id === 'string') answered.set(body.request_id, saved);
      // The write lands, then the connection drops before the reply arrives.
      if (options.dropReplies && options.dropReplies.count > 0) {
        options.dropReplies.count -= 1;
        throw new TypeError('connection reset');
      }
      return json(saved, 201);
    }
    const noteId = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    const note = notes.get(noteId);
    if (init?.method === 'PATCH') {
      if (!note) return fail(404, `No item has the id "${noteId}".`);
      if (!note.mine) return fail(403, 'That note was not saved by this connection, so it cannot be changed here.');
      note.text = `${note.text.trimEnd()}\n\n${String(body?.text).trim()}\n`;
      note.updated += 1000;
      const reply = json(item(note));
      // Another writer adds to the note between this write and the read back.
      if (options.appendAfterWrite) note.text = `${note.text.trimEnd()}\n\n${options.appendAfterWrite}\n`;
      return reply;
    }
    if (url.pathname.endsWith('/items')) return json({ items: [...notes.values()].map(item), total: notes.size });
    if (!note) return fail(404, `No item has the id "${noteId}".`);
    return json({ ...item(note), text: options.corruptReads ? 'something else' : note.text });
  }) as typeof fetch;
  return { calls, notes, fetcher };
}

let requestCount = 0;

async function cli(argv: string[], extra: Partial<Io> = {}) {
  let out = '';
  let err = '';
  const code = await run(argv, {
    out: (t) => (out += t),
    err: (t) => (err += t),
    env: { EAVESY_API_KEY: 'nt_good', HOME: '/nonexistent' },
    cwd: '/Users/someone/Developer/repackify',
    requestId: () => `req-${(requestCount += 1).toString().padStart(8, '0')}`,
    ...extra,
  });
  return { code, out, err };
}

describe('eavesy note', () => {
  test('save sends the text with the folder name as context, reads it back and says where it was filed', async () => {
    const api = fakeApi({ projects: { Repackify: ['repackify'] } });
    const saved = await cli(['note', 'save', 'Checkout', 'audit', 'done'], { fetch: api.fetcher });
    expect(saved).toMatchObject({ code: 0, err: '' });
    expect(saved.out).toContain('Saved and read back: "Checkout audit done"');
    expect(saved.out).toContain('Filed under "Repackify", matched on "repackify".');
    expect(saved.out).toContain('https://eavesy.com/app/captures/cap_1');
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual(['POST /notes', 'GET /items/cap_1']);
    expect(api.calls[0].body).toEqual({ text: 'Checkout audit done', context: 'repackify', request_id: expect.any(String) });
    expect(api.calls.every((call) => call.auth === 'Bearer nt_good')).toBe(true);
  });

  test('save takes piped text with its line breaks, a title and a named project, which replaces the context', async () => {
    const api = fakeApi({ projects: { Repackify: ['repackify'] } });
    const text = '# Plan\n\n- one\n- two\n';
    const saved = await cli(['note', 'save', '--title', 'Plan for Monday', '--project', 'Eavesy', '--json'], { fetch: api.fetcher, readStdin: async () => text });
    expect(api.calls[0].body).toEqual({ text, title: 'Plan for Monday', project: 'Eavesy', request_id: expect.any(String) });
    expect(JSON.parse(saved.out)).toMatchObject({ id: 'cap_1', project: 'Eavesy', verified: true });
    expect(api.notes.get('cap_1')?.text).toBe(text);
  });

  test('save says so when nothing or more than one project matches, and --no-context sends none', async () => {
    const none = await cli(['note', 'save', 'hello'], { fetch: fakeApi().fetcher });
    expect(none.out).toContain('Not filed under a project.');
    const two = await cli(['note', 'save', 'hello'], { fetch: fakeApi({ projects: { Repackify: ['repackify'], 'Pallet site': ['repackify'] } }).fetcher });
    expect(two.code).toBe(0);
    expect(two.out).toContain('Not filed: it matches "Repackify" (on "repackify") and "Pallet site" (on "repackify")');
    const api = fakeApi({ projects: { Repackify: ['repackify'] } });
    const off = await cli(['note', 'save', '--no-context', 'hello'], { fetch: api.fetcher });
    expect(api.calls[0].body).toEqual({ text: 'hello', request_id: expect.any(String) });
    expect(off.out).toContain('Not filed under a project.');
    const given = fakeApi({ projects: { Eavesy: ['eavesy'] } });
    await cli(['note', 'save', '--context', 'eavesy desktop', 'hello'], { fetch: given.fetcher });
    expect(given.calls[0].body).toEqual({ text: 'hello', context: 'eavesy desktop', request_id: expect.any(String) });
  });

  test('add appends to a note this key saved and reads it back; the user’s own note is refused', async () => {
    const api = fakeApi();
    await cli(['note', 'save', 'Day one'], { fetch: api.fetcher });
    const added = await cli(['note', 'add', 'cap_1', 'Day', 'two'], { fetch: api.fetcher });
    expect(added).toMatchObject({ code: 0, err: '' });
    expect(added.out).toContain('Added and read back: "Day one" (cap_1), now 17 characters');
    expect(api.notes.get('cap_1')?.text).toBe('Day one\n\nDay two\n');

    const refused = await cli(['note', 'add', 'cap_users', 'x'], { fetch: api.fetcher });
    expect(refused).toMatchObject({ code: 1, out: '' });
    expect(refused.err).toContain('not saved by this connection');
    expect(api.notes.get('cap_users')?.text).toBe('written by hand');
    expect((await cli(['note', 'add', 'cap_none', 'x'], { fetch: api.fetcher })).err).toContain('No item has the id');
  });

  test('a save that does not read back as sent is an error, not a success', async () => {
    const result = await cli(['note', 'save', 'hello'], { fetch: fakeApi({ corruptReads: true }).fetcher });
    expect(result.code).toBe(1);
    expect(result.out).toBe('');
    expect(result.err).toContain('reading it back did not return the text sent');
  });

  test('show and list say who saved each note', async () => {
    const api = fakeApi();
    await cli(['note', 'save', 'Agent log'], { fetch: api.fetcher });
    const shown = await cli(['note', 'show', 'cap_1'], { fetch: api.fetcher });
    expect(shown.out).toContain('saved by: CLI key (this key)');
    expect(shown.out).toContain('Agent log');
    expect((await cli(['note', 'show', 'cap_users'], { fetch: api.fetcher })).out).toContain('saved by: you');
    const all = await cli(['note', 'list'], { fetch: api.fetcher });
    expect(all.out.trim().split('\n')).toHaveLength(2);
    const mine = await cli(['note', 'list', '--mine'], { fetch: api.fetcher });
    expect(mine.out.trim().split('\n')).toHaveLength(1);
    expect(mine.out).toContain('this key');
    // It asks for the most the server lists, so notes by others do not crowd its own out.
    expect(api.calls.at(-1)?.path).toContain('limit=50');
    expect((await cli(['note', 'list', '--mine', '--limit', '1'], { fetch: api.fetcher })).out.trim().split('\n')).toHaveLength(1);
  });

  test('an addition read back after someone else added more is still verified', async () => {
    const api = fakeApi({ appendAfterWrite: 'added by a person' });
    await cli(['note', 'save', 'Agent log'], { fetch: api.fetcher });
    const added = await cli(['note', 'add', 'cap_1', 'second entry', '--json'], { fetch: api.fetcher });
    expect(added.code).toBe(0);
    expect(JSON.parse(added.out).verified).toBe(true);
  });

  test('a failed read back says not to send the addition again', async () => {
    const api = fakeApi({ corruptReads: true });
    api.notes.set('cap_x', { id: 'cap_x', title: 'Log', text: 'one', project: null, mine: true, updated: 1 });
    const added = await cli(['note', 'add', 'cap_x', 'two'], { fetch: api.fetcher });
    expect(added.code).toBe(1);
    expect(added.err).toContain('do not send it again');
  });

  test('a save whose reply is lost is sent again with the same request id and saved once', async () => {
    const api = fakeApi({ dropReplies: { count: 1 } });
    const waits: number[] = [];
    const saved = await cli(['note', 'save', 'Only once'], { fetch: api.fetcher, sleep: async (ms) => void waits.push(ms), requestId: () => 'req-0001-abcd' });
    expect(saved.code).toBe(0);
    const posts = api.calls.filter((call) => call.method === 'POST');
    expect(posts.map((call) => call.body?.request_id)).toEqual(['req-0001-abcd', 'req-0001-abcd']);
    expect([...api.notes.values()].filter((note) => note.text === 'Only once')).toHaveLength(1);
    expect(waits).toEqual([1000]);
  });

  test('a write that never gets through says it was sent with one request id, and reads are not retried', async () => {
    const api = fakeApi({ dropReplies: { count: 5 } });
    const result = await cli(['note', 'save', 'Lost'], { fetch: api.fetcher, sleep: async () => undefined, requestId: () => 'req-0002-abcd' });
    expect(result.code).toBe(1);
    expect(result.err).toContain('tried 3 times with the same request id');
    expect(api.calls.filter((call) => call.method === 'POST')).toHaveLength(3);
    expect([...api.notes.values()].filter((note) => note.text === 'Lost')).toHaveLength(1);
  });

  test('a retry the server holds back as unanswered says the first may have landed, not to send it again', async () => {
    const held = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') throw new Error('unexpected');
      held.posts += 1;
      if (held.posts === 1) throw new TypeError('connection reset');
      return new Response(JSON.stringify({ error: { message: 'The first call with this request_id has not reported yet, so this one wrote nothing.' } }), { status: 409 });
    }) as typeof fetch & { posts: number };
    held.posts = 0;
    const result = await cli(['note', 'save', 'Held'], { fetch: held, sleep: async () => undefined });
    expect(result.code).toBe(1);
    expect(result.err).toContain('may already have landed');
    expect(result.err).toContain('eavesy note list --mine');
  });

  test('a request id refused as used for a different call gets no "may have landed" hint, and an add points to note show', async () => {
    const answer = (message: string) => (async () => new Response(JSON.stringify({ error: { message } }), { status: 409 })) as unknown as typeof fetch;
    const reused = await cli(['note', 'save', 'X'], { fetch: answer('That request_id was already used for a different call, so nothing was written.') });
    expect(reused.err).not.toContain('may already have landed');
    const held = await cli(['note', 'add', 'cap_9', 'More'], { fetch: answer('The first call with this request_id has not reported yet, so this one wrote nothing.') });
    expect(held.err).toContain('eavesy note show cap_9');
  });

  test('each write gets its own request id', async () => {
    const api = fakeApi();
    await cli(['note', 'save', 'First'], { fetch: api.fetcher });
    await cli(['note', 'add', 'cap_1', 'More'], { fetch: api.fetcher });
    const ids = api.calls.filter((call) => call.method !== 'GET').map((call) => call.body?.request_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => typeof id === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(id))).toBe(true);
  });

  test('without a key nothing is sent, and a wrong key or missing text is explained', async () => {
    const api = fakeApi();
    const noKey = await cli(['note', 'save', 'hello'], { fetch: api.fetcher, env: {} });
    expect(noKey.code).toBe(2);
    expect(noKey.err).toContain('EAVESY_API_KEY');
    expect(api.calls).toHaveLength(0);
    const wrong = await cli(['note', 'save', 'hello'], { fetch: api.fetcher, env: { EAVESY_API_KEY: 'nt_bad' } });
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain('Check EAVESY_API_KEY');
    const empty = await cli(['note', 'save'], { fetch: api.fetcher, readStdin: async () => undefined });
    expect(empty.code).toBe(2);
    expect((await cli(['note', 'frobnicate'], { fetch: api.fetcher })).code).toBe(2);
  });

  test('the key only goes to Eavesy or to localhost', async () => {
    expect(apiUrl({})).toBe(DEFAULT_API_URL);
    expect(apiUrl({ EAVESY_API_URL: 'http://localhost:8787/v1/' })).toBe('http://localhost:8787/v1');
    expect(() => apiUrl({ EAVESY_API_URL: 'https://example.com/v1' })).toThrow('eavesy.com');
    expect(() => apiUrl({ EAVESY_API_URL: 'http://mcp.eavesy.com/v1' })).toThrow('eavesy.com');
    expect(() => apiUrl({ EAVESY_API_URL: 'https://eavesy.com.evil.test/v1' })).toThrow('eavesy.com');
    const api = fakeApi();
    const result = await cli(['note', 'save', 'hello'], { fetch: api.fetcher, env: { EAVESY_API_KEY: 'nt_good', EAVESY_API_URL: 'https://example.com/v1' } });
    expect(result.code).toBe(2);
    expect(api.calls).toHaveLength(0);
  });
});
