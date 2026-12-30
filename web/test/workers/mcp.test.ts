import { Route as MemoryRoute } from '../../src/routes/api/memory';
import { configure,dashboard,runArchivist } from '../../src/server/memory-vault';
import * as desktopService from '../../src/server/cloud-computer';
import { Route as ComputerRoute } from '../../src/routes/api/computer';
import { TabController } from '../../src/server/browser-tab';
import { openLivePage, pausedPage, saveNote } from '../../src/server/browser-handoff';
import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { BrowserRun, D1Database, R2Bucket } from '@cloudflare/workers-types';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideBrowserJob, listBrowserJobs, publicPages, runBrowserJob } from '../../src/server/browser-jobs';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import { Route as BrowserJobsRoute } from '../../src/routes/api/browser-jobs';
import { Route as McpTokensRoute } from '../../src/routes/api/mcp-tokens';
import { MCP_TOKEN_TTL_MS } from '../../src/server/mcp-token-policy';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '../../src/db/schema';
import { pollForDevice, resolveForDevice } from '../../src/server/agent-inbox';
import { finishRequest, joinLink, leaveLink, takeRequests } from '../../src/server/mac-requests';

interface TestEnv {
  DB: D1Database;
  AUDIO_BUCKET: R2Bucket;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
}

const testEnv = env as unknown as TestEnv;
type RouteHandler = (ctx: { request: Request; params: Record<string, string> }) => Promise<Response>;
const tokensRoute = (method: string) =>
  (McpTokensRoute.options as unknown as { server: { handlers: Record<string, RouteHandler> } }).server.handlers[method];

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));

const mcpEnv = (vars: Record<string, string> = {}) =>
  ({ DB: testEnv.DB, AI: {}, VECTORIZE: {}, ...vars }) as unknown as Parameters<typeof mcpWorker.fetch>[1];

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  actor.userId = 'user_mcp';
  await testEnv.DB.batch([
    testEnv.DB.prepare('DELETE FROM mcp_tokens'),
    testEnv.DB.prepare('DELETE FROM users'),
  ]);
  const now = Date.now();
  await testEnv.DB.prepare(
    `INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at)
     VALUES ('user_mcp', 'whisper', 'en', 0, ?, ?)`,
  )
    .bind(now, now)
    .run();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function mint(
  scopes?: string[],
  name='Claude',
): Promise<{ id: string; token: string; serverUrl: string; expiresAt: number; scopes: string[] }> {
  const response = await tokensRoute('POST')({
    request: new Request('https://eavesy.test/api/mcp-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, ...(scopes ? { scopes } : {}) }),
    }),
    params: {},
  });
  expect(response.status).toBe(201);
  return response.json();
}

/** A tool that fails answers with a result flagged isError. The tests read that as an error, as a JSON-RPC one used to read. */
function failuresAsErrors<T extends { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { code: number; message: string } }>(body: T): T {
  if (!body.error && body.result?.isError) return { ...body, error: { message: body.result.content?.[0]?.text ?? '' } } as unknown as T;
  return body;
}

const toolsList = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const call = (url: string, headers: Record<string, string> = {}, vars: Record<string, string> = {}) =>
  mcpWorker.fetch(
    new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: toolsList }),
    mcpEnv(vars),
  );
const expiresAt = async () =>
  (await testEnv.DB.prepare('SELECT expires_at FROM mcp_tokens').first<{ expires_at: number }>())?.expires_at;

describe('MCP tokens', () => {
  it('are minted with a 90-day expiry that settings can show', async () => {
    const before = Date.now();
    const minted = await mint();
    expect(minted.serverUrl).toBe('https://mcp.eavesy.com');
    expect(minted.token).toMatch(/^nt_/);
    expect(minted.expiresAt).toBeGreaterThanOrEqual(before + MCP_TOKEN_TTL_MS);
    expect(minted.expiresAt).toBeLessThanOrEqual(Date.now() + MCP_TOKEN_TTL_MS);

    const listed = await (await tokensRoute('GET')({ request: new Request('https://eavesy.test/api/mcp-tokens'), params: {} })).json();
    expect(listed).toEqual([expect.objectContaining({ id: minted.id, expiresAt: minted.expiresAt, usesLegacyUrl: false })]);
  });

  it('authenticate from the Authorization header', async () => {
    const { token } = await mint();
    expect((await call('https://mcp.eavesy.com/', { authorization: `Bearer ${token}` })).status).toBe(200);
    expect((await call('https://mcp.eavesy.com/', { authorization: `bearer ${token}` })).status).toBe(200);
    expect((await call('https://mcp.eavesy.com/', { authorization: 'Bearer nt_wrong' })).status).toBe(401);
  });

  it('still authenticate from the URL path during the deprecation window, and say so', async () => {
    const { id, token } = await mint();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const response = await call(`https://mcp.eavesy.com/${token}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('deprecation')).toBe('true');
    const logged = warn.mock.calls.map((args) => String(args[0])).join('\n');
    expect(logged).toContain('mcp token sent in URL path');
    expect(logged).toContain(id);
    expect(logged).not.toContain(token);

    const listed = await (await tokensRoute('GET')({ request: new Request('https://eavesy.test/api/mcp-tokens'), params: {} })).json();
    expect(listed).toEqual([expect.objectContaining({ id, usesLegacyUrl: true })]);
  });

  it('stop authenticating from the URL path once MCP_ALLOW_PATH_TOKENS is false', async () => {
    const { token } = await mint();
    const off = { MCP_ALLOW_PATH_TOKENS: 'false' };
    const response = await call(`https://mcp.eavesy.com/${token}`, {}, off);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'token must be sent in the Authorization header' });
    expect((await call('https://mcp.eavesy.com/', { authorization: `Bearer ${token}` }, off)).status).toBe(200);
  });

  it('slide their expiry forward on use, at most once a day', async () => {
    const { token } = await mint();
    const soon = Date.now() + 10 * 24 * 60 * 60 * 1000;
    await testEnv.DB.prepare('UPDATE mcp_tokens SET expires_at = ?').bind(soon).run();
    const before = Date.now();
    expect((await call('https://mcp.eavesy.com/', { authorization: `Bearer ${token}` })).status).toBe(200);
    const renewed = await expiresAt();
    expect(renewed).toBeGreaterThanOrEqual(before + MCP_TOKEN_TTL_MS);

    // Renewed an hour ago: a use now doesn't write again.
    const recent = Date.now() + MCP_TOKEN_TTL_MS - 60 * 60 * 1000;
    await testEnv.DB.prepare('UPDATE mcp_tokens SET expires_at = ?, last_used_at = ?').bind(recent, Date.now()).run();
    expect((await call('https://mcp.eavesy.com/', { authorization: `Bearer ${token}` })).status).toBe(200);
    expect(await expiresAt()).toBe(recent);
  });

  it('count against the rate limit only once the token is known to be valid', async () => {
    const { id, token } = await mint();
    await testEnv.DB.prepare('DELETE FROM rate_limits').run();
    await testEnv.DB.prepare('UPDATE mcp_tokens SET expires_at = ?').bind(Date.now() - 1).run();
    expect((await call('https://mcp.eavesy.com/', { authorization: `Bearer ${token}` })).status).toBe(401);
    expect((await call('https://mcp.eavesy.com/', { authorization: 'Bearer nt_wrong' })).status).toBe(401);
    const counted = () => testEnv.DB.prepare("SELECT key FROM rate_limits WHERE key LIKE 'mcp:%'").all<{ key: string }>();
    expect((await counted()).results).toEqual([]);

    await testEnv.DB.prepare('UPDATE mcp_tokens SET expires_at = ?').bind(Date.now() + MCP_TOKEN_TTL_MS).run();
    expect((await call('https://mcp.eavesy.com/', { authorization: `Bearer ${token}` })).status).toBe(200);
    expect((await counted()).results.map((row) => row.key.split(':').slice(0, 2).join(':'))).toEqual([`mcp:${id}`]);
  });

  it('are refused once expired', async () => {
    const { token } = await mint();
    await testEnv.DB.prepare('UPDATE mcp_tokens SET expires_at = ?').bind(Date.now() - 1).run();
    const response = await call('https://mcp.eavesy.com/', { authorization: `Bearer ${token}` });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'token expired' });
  });

  it('created before expiry existed get 90 days from their creation', async () => {
    const { token } = await mint();
    await testEnv.DB.prepare('UPDATE mcp_tokens SET expires_at = NULL, created_at = ?')
      .bind(Date.now() - MCP_TOKEN_TTL_MS - 1)
      .run();
    expect((await call('https://mcp.eavesy.com/', { authorization: `Bearer ${token}` })).status).toBe(401);
  });
});

describe('MCP scopes', () => {
  const rpc = async (token: string, method: string, params?: unknown) =>
    (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
      mcpEnv(),
    )).json<{ result?: { tools?: { name: string; scope?: string }[]; isError?: boolean; content?: { text: string }[] } }>();
  const storedScopes = async () =>
    (await testEnv.DB.prepare('SELECT scopes_json FROM mcp_tokens').first<{ scopes_json: string }>())?.scopes_json;

  it('are read-only unless writes are asked for, and read is always included', async () => {
    const readOnly = await mint();
    expect(readOnly.scopes).toEqual(['read']);
    expect(await storedScopes()).toBe('["read"]');

    await testEnv.DB.prepare('DELETE FROM mcp_tokens').run();
    const writer = await mint(['write']);
    expect(writer.scopes).toEqual(['read', 'write']);
    expect(await storedScopes()).toBe('["read","write"]');
    const listed = await (await tokensRoute('GET')({ request: new Request('https://eavesy.test/api/mcp-tokens'), params: {} })).json();
    expect(listed).toEqual([expect.objectContaining({ id: writer.id, scopes: ['read', 'write'] })]);
  });

  it('reject unknown scopes when minting', async () => {
    const response = await tokensRoute('POST')({
      request: new Request('https://eavesy.test/api/mcp-tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Claude', scopes: ['admin'] }),
      }),
      params: {},
    });
    expect(response.status).toBe(400);
  });

  it('list the tools a read connection may call, without the scope field', async () => {
    const { token } = await mint();
    const tools = (await rpc(token, 'tools/list')).result?.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([
      'agent_context',
      'search',
      'recent',
      'get',
      'search_transcripts',
      'ask_library',
      'get_action_items',
      'list_projects',
      'get_account_info',
      'send_to_human',
      'ask_human',
      'report_feedback',
      'sign_out',
      'find_freight_companies',
      'resume_work',
      'list_shared_tasks',
      'get_shared_task',
    ]);
    expect(tools.every((tool) => tool.scope === undefined)).toBe(true);
  });

  it('hide and refuse tools outside the connection’s scopes', async () => {
    const { token } = await mint();
    await testEnv.DB.prepare(`UPDATE mcp_tokens SET scopes_json = '["write"]'`).run();
    expect((await rpc(token, 'tools/list')).result?.tools?.map((tool) => tool.name)).toEqual([
      'cloud_research_propose',
      'cloud_computer_propose',
      'cloud_computer_status',
      'cloud_computer_withdraw',
      'cloud_browser_propose',
      'cloud_browser_stop',
      'cloud_browser_status',
      'send_to_my_devices',
      'save_note',
      'update_note',
      'update_action_item',
      'set_project',
      'rename',
      'check_in',
      'message_agents',
      'create_shared_task',
      'claim_shared_task',
      'update_shared_task',
    ]);
    const refused = (await rpc(token, 'tools/call', { name: 'recent_meetings', arguments: {} })).result;
    expect(refused?.isError).toBe(true);
    expect(refused?.content?.[0]?.text).toContain('needs read access');
  });

  it('treat an unreadable scopes value as read-only', async () => {
    const { token } = await mint(['write']);
    await testEnv.DB.prepare(`UPDATE mcp_tokens SET scopes_json = 'oops'`).run();
    expect((await rpc(token, 'tools/list')).result?.tools?.length).toBe(17);
  });
});

describe('MCP account tools', () => {
  const rpc = async (token: string, method: string, params?: unknown) =>
    (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
      mcpEnv(),
    )).json<{
      result?: { tools?: { name: string; annotations?: Record<string, boolean> }[]; content?: { text: string }[] };
      error?: unknown;
    }>();
  const callJson = async (token: string, name: string) =>
    JSON.parse((await rpc(token, 'tools/call', { name, arguments: {} })).result?.content?.[0]?.text ?? 'null');

  it('mark only the library tools as read-only', async () => {
    const { token } = await mint();
    const tools = (await rpc(token, 'tools/list')).result?.tools ?? [];
    const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    expect(hints.search).toEqual({ title: 'Search library', readOnlyHint: true, openWorldHint: false });
    expect(hints.get_account_info?.readOnlyHint).toBe(true);
    expect(hints.send_to_human).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hints.ask_human).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hints.sign_out).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    // A suggestion for the user to review: not a plain read, but it changes nothing they see.
    expect(hints.report_feedback).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(tools.every((tool) => tool.annotations !== undefined)).toBe(true);
  });

  it('say which account and connection the token belongs to', async () => {
    await testEnv.DB.prepare(`UPDATE users SET email = 'ada@example.com', display_name = 'Ada' WHERE id = 'user_mcp'`).run();
    const minted = await mint(['write']);
    const info = await callJson(minted.token, 'get_account_info');
    expect(info).toEqual({
      email: 'ada@example.com',
      name: 'Ada',
      team: null,
      connection: {
        name: 'Claude',
        access: ['read', 'write'],
        kind: 'token',
        created_at: expect.any(String),
        expires_at: new Date(minted.expiresAt).toISOString(),
      },
    });
  });

  it('sign out only the calling connection', async () => {
    const first = await mint();
    const second = await mint();
    expect((await callJson(first.token, 'sign_out')).status).toBe('signed_out');
    const after = await call('https://mcp.eavesy.com/', { authorization: `Bearer ${first.token}` });
    expect(after.status).toBe(401);
    expect((await rpc(second.token, 'tools/list')).result?.tools?.length).toBe(17);
  });
});

describe('MCP meetings', () => {
  const call = async (token: string, name: string, args: Record<string, unknown>) => {
    const body = await (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      mcpEnv(),
    )).json<{ result?: { isError?: boolean; content?: { text: string }[] } }>();
    return JSON.parse(body.result?.content?.[0]?.text ?? 'null') as Record<string, unknown> & Record<string, unknown>[];
  };

  beforeEach(async () => {
    const now = Date.now();
    await testEnv.DB.prepare(
      `INSERT INTO folders (id, user_id, name, about, vocabulary_json, match_json) VALUES ('p1', 'user_mcp', 'eavesy', 'Mac recorder.', '["Tauri"]', '[]')`,
    ).run();
    await testEnv.DB.prepare(
      `INSERT INTO meetings (id, user_id, title, started_at, source, status, folder_id, speaker_names_json, agent_transcript_md, transcript_kind, created_at, updated_at)
       VALUES ('m1', 'user_mcp', 'Cask fix', ?, 'desktop', 'complete', 'p1', '{"you":"Will"}', '<transcript kind="conversation">
Will: Bump it.
</transcript>', 'conversation', ?, ?),
              ('m2', 'user_mcp', 'Other', ?, 'desktop', 'complete', NULL, NULL, NULL, NULL, ?, ?)`,
    ).bind(now, now, now, now - 1, now, now).run();
    await testEnv.DB.prepare(
      `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, speaker_id, text) VALUES ('t1', 'm1', 0, 1000, 'you', 'um bump it')`,
    ).run();
  });

  afterEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare('DELETE FROM transcript_segments'),
      testEnv.DB.prepare('DELETE FROM meetings'),
      testEnv.DB.prepare('DELETE FROM folders'),
    ]);
  });

  it('give the agent-ready transcript by default and the raw one on request', async () => {
    const { token } = await mint();
    const agent = await call(token, 'get_meeting', { id: 'm1' });
    expect(agent).toMatchObject({ project: 'eavesy', transcript_kind: 'conversation' });
    expect(agent.transcript).toContain('Will: Bump it.');
    const raw = await call(token, 'get_meeting', { id: 'm1', transcript_format: 'raw' });
    expect(raw.transcript).toBe('[00:00] Will: um bump it');
  });

  it('list the projects a team shares, and give the team’s context', async () => {
    const now = Date.now();
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES ('user_lead', 'whisper', 'en', 0, ?, ?)`,
      ).bind(now, now),
      testEnv.DB.prepare(
        `INSERT INTO teams (id, name, created_by, about, vocabulary_json, created_at, updated_at) VALUES ('team_mcp', 'Acme', 'user_lead', 'Billing software.', '["Ledgerly"]', ?, ?)`,
      ).bind(now, now),
      testEnv.DB.prepare(`INSERT INTO team_members (team_id, user_id, role, created_at) VALUES ('team_mcp', 'user_lead', 'owner', ?), ('team_mcp', 'user_mcp', 'member', ?)`).bind(now, now),
      testEnv.DB.prepare(
        `INSERT INTO folders (id, user_id, name, about, vocabulary_json, match_json, team_id) VALUES ('f_team', 'user_lead', 'Roadmap', 'Next quarter.', '[]', '[]', 'team_mcp')`,
      ),
    ]);
    try {
      const { token } = await mint();
      const { projects } = (await call(token, 'list_projects', {})) as unknown as { projects: Record<string, unknown>[] };
      expect(projects).toContainEqual({ name: 'Roadmap', about: 'Next quarter.', terms: [], people: null, recordings: 0, shared_with_team: true });
      expect(projects[0].name).toBe('eavesy');
      const info = await call(token, 'get_account_info', {});
      expect(info.team).toEqual({ name: 'Acme', role: 'member', about: 'Billing software.', terms: ['Ledgerly'] });

      // A shared project with the same name must not shadow the personal one.
      await testEnv.DB.prepare("UPDATE folders SET name = 'Eavesy' WHERE id = 'f_team'").run();
      await testEnv.DB.prepare("UPDATE meetings SET folder_id = 'f_team' WHERE id = 'm2'").run();
      const filtered = await call(token, 'recent_meetings', { project: 'Eavesy' });
      expect(filtered.map((item) => item.id)).toEqual(['m1']);
      expect((await call(token, 'get', { id: 'm2' })).project).toBe('Eavesy');
      await testEnv.DB.prepare("DELETE FROM team_members WHERE user_id = 'user_mcp' AND team_id = 'team_mcp'").run();
      expect((await call(token, 'get', { id: 'm2' })).project).toBeNull();
      expect((await call(token, 'recent_meetings', {})).find((item) => item.id === 'm2')?.project).toBeNull();
    } finally {
      await testEnv.DB.batch([
        testEnv.DB.prepare(`DELETE FROM team_members WHERE team_id = 'team_mcp'`),
        testEnv.DB.prepare(`DELETE FROM teams WHERE id = 'team_mcp'`),
        testEnv.DB.prepare(`DELETE FROM folders WHERE id = 'f_team'`),
        testEnv.DB.prepare(`DELETE FROM users WHERE id = 'user_lead'`),
      ]);
    }
  });

  it('list projects and filter recent meetings by one', async () => {
    const { token } = await mint();
    expect(await call(token, 'list_projects', {})).toEqual({
      projects: [{ name: 'eavesy', about: 'Mac recorder.', terms: ['Tauri'], people: null, recordings: 1 }],
    });
    const recent = await call(token, 'recent_meetings', { project: 'Eavesy' });
    expect(recent.map((meeting) => meeting.id)).toEqual(['m1']);
    expect(recent[0].project).toBe('eavesy');
  });

  const raw = async (token: string, body: unknown, vars: Record<string, string> = {}) =>
    failuresAsErrors(await (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      mcpEnv(vars),
    )).json<{ result?: { isError?: boolean; content?: { text: string }[] }; error?: { code: number; message: string } }>());
  const tool = (token: string, name: string, args: unknown, vars: Record<string, string> = {}) =>
    raw(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, vars);

  it('clamp list limits to 1–50 and ignore ones that are not numbers', async () => {
    const { token } = await mint();
    expect(await call(token, 'recent_meetings', { limit: -1 })).toHaveLength(1);
    expect(await call(token, 'recent_meetings', { limit: 0 })).toHaveLength(2);
    expect(await call(token, 'recent_meetings', { limit: 'lots' })).toHaveLength(2);
    expect(await call(token, 'recent_meetings', { limit: 1e9 })).toHaveLength(2);
  });

  it('hide imports that have not finished, as search does', async () => {
    const { token } = await mint();
    const now = Date.now();
    await testEnv.DB.prepare(
      `INSERT INTO meetings (id, user_id, title, started_at, source, status, created_at, updated_at)
       VALUES ('m3', 'user_mcp', 'Half imported', ?, 'import', 'processing', ?, ?)`,
    ).bind(now + 1, now, now).run();
    expect((await call(token, 'recent_meetings', {})).map((meeting) => meeting.id)).toEqual(['m1', 'm2']);
    expect((await tool(token, 'get_meeting', { id: 'm3' })).error?.message).toContain('No item has the id "m3"');
  });

  it('match LIKE wildcards literally and refuse a query that is not text', async () => {
    const { token } = await mint();
    const now = Date.now();
    await testEnv.DB.prepare(
      `INSERT INTO dictations (id, user_id, title, transcript, duration_sec, created_at)
       VALUES ('d1', 'user_mcp', 'a', 'rename user_id', 1, ?), ('d2', 'user_mcp', 'b', 'rename userXid', 1, ?),
              ('d3', 'user_mcp', 'c', '100% done', 1, ?), ('d4', 'user_mcp', 'd', '100 done', 1, ?)`,
    ).bind(now, now, now, now).run();
    try {
      expect((await call(token, 'search_dictations', { query: 'user_id' })).map((d) => d.id)).toEqual(['d1']);
      expect((await call(token, 'search_dictations', { query: '100%' })).map((d) => d.id)).toEqual(['d3']);
      expect(await call(token, 'search_dictations', { query: 42 })).toEqual([]);
    } finally {
      await testEnv.DB.prepare('DELETE FROM dictations').run();
    }
  });

  it('count model-backed tools against the user’s daily quotas, as the web app does', async () => {
    const { token } = await mint();
    const day = Math.floor(Date.now() / 86_400_000);
    await testEnv.DB.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1000, ?)')
      .bind(`budget:user:search:user_mcp:${day}`, (day + 1) * 86_400_000).run();
    try {
      const passages = await tool(token, 'search_transcripts', { query: 'cask fix' });
      expect(passages.error?.message).toContain('today’s limit');
      const library = await tool(token, 'search_library', { query: 'cask fix' });
      expect(library.error?.message).toContain('today’s limit');
      // Tools that don't call a model are not counted.
      expect((await tool(token, 'recent_meetings', {})).error).toBeUndefined();

      // A call whose model call fails gives its use back. (The test Worker
      // has no working AI binding, so the model call throws.)
      await testEnv.DB.prepare('UPDATE rate_limits SET count = 5').run();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      // With only words that carry no meaning there is nothing to fall back on, so the call fails.
      expect((await tool(token, 'search_transcripts', { query: 'what about that' })).error?.message).toContain('problem on its side');
      expect(await testEnv.DB.prepare('SELECT count FROM rate_limits').first()).toEqual({ count: 5 });
      // With real words, the passages still come back by word match when the model is down.
      expect((await tool(token, 'search_transcripts', { query: 'cask fix' })).error).toBeUndefined();
    } finally {
      await testEnv.DB.prepare('DELETE FROM rate_limits').run();
    }
  });

  it('answer across recordings on the account’s own model, and say what to do when it is down or the day is spent', async () => {
    const { token } = await mint();
    const question = 'What did we decide about the cask fix?';
    await testEnv.DB.prepare(
      `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, speaker_id, text) VALUES ('ask1', 'm1', 0, 4000, 'you', 'We decided to ship the cask fix on Friday.')`,
    ).run();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const asked = (ai: unknown) => tool(token, 'ask_library', { question }, { AI: ai } as unknown as Record<string, string>);
    const used = async () => (await testEnv.DB.prepare(`SELECT count FROM rate_limits WHERE key LIKE 'budget:user:chat:%'`).first<{ count: number }>())?.count ?? 0;
    try {
      // A working model: every claim comes back with the passage it cites.
      const answering = {
        run: async (model: string, input: { messages?: { content: string }[] }) => {
          if (model.includes('embedding')) throw new Error('no vectors in this test');
          const sources = (JSON.parse(input.messages?.[1].content ?? '{}') as { sources: { id: string }[] }).sources;
          return { response: { claims: [{ text: 'The cask fix ships Friday.', kind: 'decision', sourceIds: [sources[0].id] }], unanswered: [] } };
        },
      };
      const answer = await asked(answering);
      expect(answer.error).toBeUndefined();
      expect(answer.result?.content?.[0].text).toContain('We decided to ship the cask fix on Friday.');
      expect(await used()).toBe(1);

      // The model is down: a message that says what to do instead, and the use is given back.
      const down = await asked({ run: async () => { throw new Error('model unavailable'); } });
      expect(down.error?.message).toContain('answer model did not respond');
      expect(down.error?.message).toContain('search_transcripts');
      expect(await used()).toBe(1);
      // Passages are still found by their words.
      expect((await tool(token, 'search_transcripts', { query: 'cask fix' })).error).toBeUndefined();

      // The day's answers are spent.
      await testEnv.DB.prepare(`UPDATE rate_limits SET count = 300 WHERE key LIKE 'budget:user:chat:%'`).run();
      expect((await asked(answering)).error?.message).toContain('today’s limit');
    } finally {
      await testEnv.DB.batch([testEnv.DB.prepare('DELETE FROM rate_limits'), testEnv.DB.prepare(`DELETE FROM transcript_segments WHERE id = 'ask1'`)]);
    }
  });

  it('answer a request that is not an object, and keep internal errors to themselves', async () => {
    const { token } = await mint();
    expect((await raw(token, null)).error?.code).toBe(-32600);
    expect((await raw(token, [1, 2])).error?.code).toBe(-32600);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The test Worker has no working AI binding, so the model call inside throws.
    const failed = await raw(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_transcripts', arguments: { query: 'what about that' } } });
    expect(failed.result?.isError).toBe(true);
    expect(failed.result?.content?.[0]?.text).toMatch(/^Eavesy could not finish search_transcripts because of a problem on its side/);
    expect(failed.result?.content?.[0]?.text).not.toMatch(/AI|run is not|TypeError/);
    const unknown = (await raw(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } })).error;
    expect(unknown?.code).toBe(-32602);
    expect(unknown?.message).toMatch(/^Unknown tool: no_such_tool/);
  });
});

describe('MCP library items', () => {
  const DAY = 86_400_000;
  const T0 = Date.parse('2026-10-20T12:00:00Z');
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const vectorQueries: unknown[] = [];
  const itemsEnv = () =>
    ({
      DB: testEnv.DB,
      AUDIO_BUCKET: testEnv.AUDIO_BUCKET,
      AI: { run: async () => ({ data: [Array.from({ length: 1024 }, () => 0.1)] }) },
      VECTORIZE: {
        query: async (...args: unknown[]) => {
          vectorQueries.push(args);
          return {
            matches: [
              { id: 'vec_meeting', score: 0.7, metadata: { userId: 'user_mcp', sourceType: 'meeting', sourceId: 'meet_meaning' } },
              { id: 'vec_dictation', score: 0.6, metadata: { userId: 'user_mcp', sourceType: 'dictation', sourceId: 'dict_meaning' } },
            ],
          };
        },
      },
    }) as unknown as Parameters<typeof mcpWorker.fetch>[1];
  const rpc = async (token: string, name: string, args: Record<string, unknown>) =>
    failuresAsErrors(await (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      itemsEnv(),
    )).json<{
      result?: { isError?: boolean; content?: { type: string; text?: string; data?: string; mimeType?: string }[]; structuredContent?: unknown };
      error?: { code: number; message: string };
    }>());
  const call = async (token: string, name: string, args: Record<string, unknown>) =>
    JSON.parse((await rpc(token, name, args)).result?.content?.[0]?.text ?? 'null');
  const ids = async (token: string, name: string, args: Record<string, unknown>) =>
    ((await call(token, name, args)).items as { id: string }[]).map((item) => item.id);

  beforeEach(async () => {
    vectorQueries.length = 0;
    const capture = `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, transcript, transcript_status, folder_id, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, 'desktop', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    await testEnv.DB.batch([
      testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, about, vocabulary_json, match_json) VALUES ('p1', 'user_mcp', 'Eavesy', '', '[]', '[]')`),
      testEnv.DB.prepare(
        `INSERT INTO meetings (id, user_id, title, description, started_at, source, status, folder_id, created_at, updated_at)
         VALUES ('meet_words', 'user_mcp', 'Pricing review', 'We set the price.', ?, 'desktop', 'complete', 'p1', ?, ?),
                ('meet_meaning', 'user_mcp', 'Standup', 'Daily sync.', ?, 'desktop', 'complete', NULL, ?, ?)`,
      ).bind(T0, T0, T0, T0 - DAY, T0, T0),
      testEnv.DB.prepare(`INSERT INTO user_notes (meeting_id, content_md, updated_at) VALUES ('meet_words', 'Ask Ada about pricing.', ?)`).bind(T0),
      testEnv.DB.prepare(
        `INSERT INTO dictations (id, user_id, title, transcript, cleaned_text, duration_sec, created_at)
         VALUES ('dict_words', 'user_mcp', 'Dictation', 'um pricing tiers', 'Pricing tiers.', 4, ?),
                ('dict_meaning', 'user_mcp', 'Dictation', 'ship friday', NULL, 2, ?)`,
      ).bind(T0 - 2 * DAY, T0 - 3 * DAY),
      testEnv.DB.prepare(capture).bind('cap_note', 'user_mcp', 'note', 'note', 'Groceries', 'users/user_mcp/captures/cap_note.md', 'text/markdown', 30,
        '# Groceries\n\n- oat milk\n- pricing stickers', 'complete', null, T0 - 4 * DAY, T0, null),
      testEnv.DB.prepare(capture).bind('cap_old_note', 'user_mcp', 'note', 'note', 'Old note', 'users/user_mcp/captures/cap_old_note.md', 'text/markdown', 9,
        null, 'none', null, T0 - 5 * DAY, T0, null),
      testEnv.DB.prepare(capture).bind('cap_shot', 'user_mcp', 'image', 'screenshot', 'Screenshot', 'users/user_mcp/captures/cap_shot.png', 'image/png', PNG.byteLength,
        'Pricing page: $10 a month', 'complete', 'p1', T0 - 6 * DAY, T0, null),
      testEnv.DB.prepare(capture).bind('cap_gone', 'user_mcp', 'note', 'note', 'Pricing draft', 'users/user_mcp/captures/cap_gone.md', 'text/markdown', 5,
        'pricing', 'complete', null, T0 - DAY, T0, T0),
      testEnv.DB.prepare(
        `INSERT INTO embeddings (id, user_id, source_type, source_id, chunk_idx, content_excerpt, created_at)
         VALUES ('vec_meeting', 'user_mcp', 'meeting', 'meet_meaning', 0, 'We talked about what to charge.', ?),
                ('vec_dictation', 'user_mcp', 'dictation', 'dict_meaning', 0, 'ship friday', ?)`,
      ).bind(T0, T0),
    ]);
    await testEnv.AUDIO_BUCKET.put('users/user_mcp/captures/cap_old_note.md', 'Old words');
    await testEnv.AUDIO_BUCKET.put('users/user_mcp/captures/cap_shot.png', PNG);
  });

  afterEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare('DELETE FROM embeddings'),
      testEnv.DB.prepare('DELETE FROM captures'),
      testEnv.DB.prepare('DELETE FROM dictations'),
      testEnv.DB.prepare('DELETE FROM user_notes'),
      testEnv.DB.prepare('DELETE FROM meetings'),
      testEnv.DB.prepare('DELETE FROM folders'),
      testEnv.DB.prepare('DELETE FROM rate_limits'),
    ]);
  });

  it('list everything newest first, with structured results, and filter by kind, project and date', async () => {
    const { token } = await mint();
    const response = await rpc(token, 'recent', {});
    const parsed = JSON.parse(response.result?.content?.[0]?.text ?? 'null');
    expect(response.result?.structuredContent).toEqual(parsed);
    expect(parsed.items.map((item: { id: string }) => item.id)).toEqual([
      'meet_words', 'meet_meaning', 'dict_words', 'dict_meaning', 'cap_note', 'cap_old_note', 'cap_shot',
    ]);
    expect(parsed.items[0]).toEqual({
      id: 'meet_words',
      kind: 'meeting',
      title: 'Pricing review',
      excerpt: 'We set the price.',
      project: 'Eavesy',
      created_at: '2026-10-20T12:00:00.000Z',
      duration_sec: null,
      url: 'https://eavesy.com/app/meetings/meet_words',
      // No length, no calendar event and one speaker: not a meeting.
      recording_type: 'voice_note',
    });
    expect(parsed.total).toBe(7);
    expect(parsed.items[4]).toMatchObject({ kind: 'note', excerpt: '# Groceries - oat milk - pricing stickers', url: 'https://eavesy.com/app/captures/cap_note' });

    expect(await ids(token, 'recent', { kinds: ['note', 'image'] })).toEqual(['cap_note', 'cap_old_note', 'cap_shot']);
    expect(await ids(token, 'recent', { kinds: 'dictation' })).toEqual(['dict_words', 'dict_meaning']);
    // Dictations have no project, so a project leaves them out.
    expect(await ids(token, 'recent', { project: 'eavesy' })).toEqual(['meet_words', 'cap_shot']);
    expect(await ids(token, 'recent', { since: '2026-10-16', until: '2026-10-18' })).toEqual(['dict_words', 'dict_meaning', 'cap_note']);
    expect(await ids(token, 'recent', { until: '2026-10-19T00:00:00Z' })).toEqual(['dict_words', 'dict_meaning', 'cap_note', 'cap_old_note', 'cap_shot']);
    expect(await ids(token, 'recent', { limit: 2 })).toEqual(['meet_words', 'meet_meaning']);
  });

  it('refuse a kind, date or project it does not know', async () => {
    const { token } = await mint();
    expect((await rpc(token, 'recent', { kinds: ['email'] })).error?.message).toContain('unknown kind "email"');
    expect((await rpc(token, 'recent', { since: 'last week' })).error?.message).toContain('since must be an ISO 8601');
    expect((await rpc(token, 'recent', { since: '2026-10-20', until: '2026-10-01' })).error?.message).toBe('since must be before until');
    expect((await rpc(token, 'search', { query: 'x', project: 'nope' })).error?.message).toContain('No project is named "nope"');
  });

  it('search words across every kind and meaning across recordings and dictations, best first', async () => {
    const { token } = await mint();
    const { items, understood } = await call(token, 'search', { query: 'pricing' });
    // Word matches first, the title match on top; then what is only close in meaning.
    expect(items.map((item: { id: string }) => item.id)).toEqual(['meet_words', 'dict_words', 'cap_note', 'cap_shot', 'meet_meaning', 'dict_meaning']);
    const scores = items.map((item: { score: number }) => item.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(scores[0]).toBeLessThanOrEqual(1);
    expect(scores[5]).toBeGreaterThan(0);
    expect(items[0].matched_in).toEqual(expect.arrayContaining(['title', 'notes']));
    // The passage that matched: here the user's own note on the recording.
    expect(items[0].excerpt).toBe('Ask Ada about pricing.');
    expect(items[4].matched_in).toEqual(['meaning']);
    expect(understood).toEqual({ words: 'pricing' });
    expect(items.find((item: { id: string }) => item.id === 'meet_meaning').excerpt).toBe('We talked about what to charge.');
    expect(items.find((item: { id: string }) => item.id === 'cap_shot').excerpt).toBe('Pricing page: $10 a month');
    expect(vectorQueries).toHaveLength(1);
    const day = Math.floor(Date.now() / DAY);
    expect(await testEnv.DB.prepare('SELECT count FROM rate_limits WHERE key = ?').bind(`budget:user:search:user_mcp:${day}`).first()).toEqual({ count: 1 });

    expect(await ids(token, 'search', { query: 'pricing', kinds: ['image'], project: 'Eavesy' })).toEqual(['cap_shot']);
    expect(await ids(token, 'search', { query: 'pricing', since: '2026-10-19' })).toEqual(['meet_words', 'meet_meaning']);
    expect((await rpc(token, 'search', { query: '  ' })).error?.message).toContain('query is required');
  });

  it('search notes and captures without a model call or a quota', async () => {
    const { token } = await mint();
    expect(await ids(token, 'search', { query: 'oat milk', kinds: ['note', 'image', 'video', 'audio'] })).toEqual(['cap_note']);
    expect(vectorQueries).toHaveLength(0);
    expect(await testEnv.DB.prepare(`SELECT count(*) AS n FROM rate_limits WHERE key LIKE 'budget:user:%'`).first()).toEqual({ n: 0 });
  });

  it('get a recording with the user’s notes, a dictation, a note and a screenshot with its image', async () => {
    const { token } = await mint();
    expect(await call(token, 'get', { id: 'meet_words' })).toMatchObject({
      kind: 'meeting',
      title: 'Pricing review',
      notes: 'Ask Ada about pricing.',
      project: 'Eavesy',
    });
    expect(await call(token, 'get_meeting', { id: 'meet_words' })).toMatchObject({ notes: 'Ask Ada about pricing.' });
    expect(await call(token, 'get', { id: 'dict_words' })).toMatchObject({ kind: 'dictation', text: 'Pricing tiers.', transcript: 'um pricing tiers' });
    expect(await call(token, 'get', { id: 'cap_note' })).toMatchObject({ kind: 'note', text: '# Groceries\n\n- oat milk\n- pricing stickers' });
    // A note from before its text was kept on the row is read from R2.
    expect(await call(token, 'get', { id: 'cap_old_note' })).toMatchObject({ text: 'Old words' });

    const shot = await rpc(token, 'get', { id: 'cap_shot' });
    expect(JSON.parse(shot.result?.content?.[0]?.text ?? 'null')).toMatchObject({
      kind: 'image',
      text: 'Pricing page: $10 a month',
      project: 'Eavesy',
      image_attached: true,
      url: 'https://eavesy.com/app/captures/cap_shot',
    });
    expect(shot.result?.content?.[1]).toEqual({ type: 'image', mimeType: 'image/png', data: btoa(String.fromCharCode(...PNG)) });
    expect(shot.result?.structuredContent).toBeUndefined();

    // Too big to attach: the text and details still come back.
    await testEnv.DB.prepare(`UPDATE captures SET bytes = ? WHERE id = 'cap_shot'`).bind(4 * 1024 * 1024 + 1).run();
    const big = await rpc(token, 'get', { id: 'cap_shot' });
    expect(JSON.parse(big.result?.content?.[0]?.text ?? 'null')).toMatchObject({ text: 'Pricing page: $10 a month', image_attached: false });
    expect(big.result?.content).toHaveLength(1);

    expect((await rpc(token, 'get', { id: 'cap_gone' })).error?.message).toContain('No item has the id "cap_gone"');
    expect((await rpc(token, 'get', { id: 'nope' })).error?.message).toContain('No item has the id "nope"');
  });

  it('never reach another user’s items', async () => {
    const { token } = await mint();
    const now = Date.now();
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES ('user_other', 'whisper', 'en', 0, ?, ?)`,
      ).bind(now, now),
      testEnv.DB.prepare(
        `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, transcript, created_at, updated_at)
         VALUES ('cap_theirs', 'user_other', 'note', 'note', 'desktop', 'Pricing', 'users/user_other/captures/cap_theirs.md', 'text/markdown', 7, 'pricing', ?, ?)`,
      ).bind(now, now),
    ]);
    try {
      expect(await ids(token, 'search', { query: 'pricing', kinds: ['note'] })).toEqual(['cap_note']);
      expect(await ids(token, 'recent', { kinds: ['note'] })).not.toContain('cap_theirs');
      expect((await rpc(token, 'get', { id: 'cap_theirs' })).error?.message).toContain('No item has the id "cap_theirs"');
    } finally {
      await testEnv.DB.prepare(`DELETE FROM captures WHERE user_id = 'user_other'`).run();
    }
  });
});

describe('MCP write tools', () => {
  const T0 = Date.parse('2026-10-20T12:00:00Z');
  const ACTION_ITEMS = JSON.stringify([{ text: 'Ship the cask', completed: false }, 'not an item', { text: 'Email Ada', owner: 'Will', completed: false }]);
  const rpc = async (token: string, name: string, args: Record<string, unknown>) =>
    (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      ({ DB: testEnv.DB, AUDIO_BUCKET: testEnv.AUDIO_BUCKET, AI: {}, VECTORIZE: {} }) as unknown as Parameters<typeof mcpWorker.fetch>[1],
    )).json<{ result?: { isError?: boolean; content?: { text: string }[] }; error?: { code: number; message: string } }>();
  const call = async (token: string, name: string, args: Record<string, unknown>) =>
    JSON.parse((await rpc(token, name, args)).result?.content?.[0]?.text ?? 'null');
  const error = async (token: string, name: string, args: Record<string, unknown>) => {
    const body = await rpc(token, name, args);
    return body.error?.message ?? (body.result?.isError ? body.result.content?.[0]?.text : undefined);
  };
  const row = (sql: string, ...values: unknown[]) => testEnv.DB.prepare(sql).bind(...values).first();
  /** The rebuild is queued after the response, so the stale copy goes a moment later. */
  const staleCopyDropped = async () => {
    for (let i = 0; i < 50; i++) {
      if ((await row(`SELECT agent_transcript_md AS md FROM meetings WHERE id = 'meet_one'`))?.md === null) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  };

  beforeEach(async () => {
    const now = Date.now();
    await testEnv.DB.batch([
      testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, about, vocabulary_json, match_json) VALUES ('p1', 'user_mcp', 'Eavesy', '', '[]', '[]')`),
      testEnv.DB.prepare(
        `INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES ('user_other', 'whisper', 'en', 0, ?, ?)`,
      ).bind(now, now),
      testEnv.DB.prepare(
        `INSERT INTO meetings (id, user_id, title, started_at, source, status, agent_transcript_md, created_at, updated_at)
         VALUES ('meet_one', 'user_mcp', 'Standup', ?, 'desktop', 'complete', '<transcript title="Standup">', ?, ?),
                ('meet_theirs', 'user_other', 'Theirs', ?, 'desktop', 'complete', NULL, ?, ?)`,
      ).bind(T0, T0, T0, T0, T0, T0),
      testEnv.DB.prepare(
        `INSERT INTO summaries (id, meeting_id, tldr, action_items_json, generated_by_model, generated_at)
         VALUES ('sum_one', 'meet_one', 'Short.', ?, 'test', ?), ('sum_theirs', 'meet_theirs', 'Theirs.', ?, 'test', ?)`,
      ).bind(ACTION_ITEMS, T0, ACTION_ITEMS, T0),
      testEnv.DB.prepare(
        `INSERT INTO dictations (id, user_id, title, transcript, duration_sec, created_at) VALUES ('dict_one', 'user_mcp', 'Dictation', 'ship it', 2, ?)`,
      ).bind(T0),
      testEnv.DB.prepare(
        `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, created_at, updated_at)
         VALUES ('cap_shot', 'user_mcp', 'image', 'screenshot', 'desktop', 'Screenshot', 'users/user_mcp/captures/cap_shot.png', 'image/png', 3, ?, ?)`,
      ).bind(T0, T0),
    ]);
  });

  afterEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare('DELETE FROM summaries'),
      testEnv.DB.prepare('DELETE FROM captures'),
      testEnv.DB.prepare('DELETE FROM dictations'),
      testEnv.DB.prepare('DELETE FROM meetings'),
      testEnv.DB.prepare('DELETE FROM folders'),
      testEnv.DB.prepare('DELETE FROM rate_limits'),
    ]);
  });

  const mode = (id:string, setting:string) => tokensRoute('PATCH')({
    request:new Request('https://eavesy.test/api/mcp-tokens',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({id,mode:setting})}),params:{},
  });
  it('round trips check-ins and approved context across three distinct library connections', async()=>{
    const connections=[];
    for(const name of ['Claude','ChatGPT','Gemini']){
      const client=await mint(['write'],name);
      expect((await mode(client.id,'remember')).status).toBe(200);
      connections.push(client);
    }
    const post=(body:unknown)=> (MemoryRoute.options as unknown as {server:{handlers:{POST:RouteHandler}}}).server.handlers.POST({
      request:new Request('https://eavesy.test/api/memory',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),params:{}
    });
    const review=async()=>dashboard(testEnv.DB,'user_mcp');
    const proposal={op:'import',topic:'Snowdrop',client:'Gemini',single:false,text:'We decided to launch at dawn. We decided to launch at dawn. Preference: password = unsafe'};
    expect(await (await post(proposal)).json()).toEqual({added:1});
    expect(await (await post(proposal)).json()).toEqual({added:0});
    const [card]=(await review()).cards;
    const recall=(token:string)=>call(token,'agent_context',{query:'Snowdrop'});
    expect((await recall(connections[0].token)).reviewed_memories).toBeUndefined();
    actor.userId='user_other';
    expect((await post({...card,op:'save',state:'shared'})).status).toBe(409);
    const outsider=await mint();
    actor.userId='user_mcp';
    expect((await post({...card,op:'save',state:'shared'})).status).toBe(200);
    expect((await post({...card,op:'forget'})).status).toBe(409);
    expect((await recall(outsider.token)).reviewed_memories).toBeUndefined();
    for(const [i,client] of connections.entries()){
      const context=await recall(client.token);
      expect(context.reviewed_memories[0]).toMatchObject({text:card.body});
      const saved=await call(client.token,'remember',{topic:'Snowdrop',category:'handoff',text:'Phase '+i+' finished',check_in:context.check_in});
      const next=connections[(i+1)%connections.length];
      expect((await recall(next.token)).memories.some((m:{id:string})=>m.id===saved.id)).toBe(true);
      const activity=await testEnv.DB.prepare('select agent_activity from mcp_tokens where id=?').bind(client.id).first<string>('agent_activity');
      expect(JSON.parse(activity!).slice(-2)).toMatchObject([{tool:'agent_context',checkIn:context.check_in},{tool:'remember',checkIn:context.check_in}]);
    }
    expect((await post({...(await review()).cards[0],op:'save',state:'private'})).status).toBe(200);
    expect((await recall(connections[0].token)).reviewed_memories).toBeUndefined();
    expect((await post({...(await review()).cards[0],op:'forget'})).status).toBe(200);
    expect(await (await post(proposal)).json()).toEqual({added:0});
  });

  it('pages memory by stable IDs without losing rows when later cards change',async()=>{
    const db=testEnv.DB;
    await db.prepare(`with recursive seq(i) as (select 1 union all select i+1 from seq where i<52)
      insert into memory_cards(id,user_id,fingerprint,section,topic,body,state,source,created,updated)
      select printf('card%02d',i),'user_mcp',i,'Projects','Tulip','Test','shared','test',i,i from seq`).run();
    const first=await dashboard(db,'user_mcp');
    expect(first.cards).toHaveLength(50);
    expect(first.more).toBe(true);
    await db.prepare("update memory_cards set updated=999 where id='card52'").run();
    const rest=await dashboard(db,'user_mcp',first.cards.at(-1)!.id);
    expect(rest.cards.map(c=>c.id)).toEqual(['card51','card52']);
    expect(rest.more).toBe(false);
  });

  it('scans only opted-in libraries and hides suggestions when sources are deleted',async()=>{
    const db=testEnv.DB;
    const now=Date.now()+1000;
    await db.prepare("update meetings set transcript_override_md='I prefer quiet rooms.', updated_at=?").bind(now).run();
    await runArchivist(db,now);
    expect((await dashboard(db,'user_mcp')).cards).toHaveLength(0);
    await configure(db,'user_mcp',true,now);
    await runArchivist(db,now+1);
    expect((await dashboard(db,'user_mcp')).cards).toMatchObject([{body:'I prefer quiet rooms.',meeting:'meet_one',state:'proposed'}]);
    expect((await dashboard(db,'user_other')).cards).toHaveLength(0);
    await db.prepare("update meetings set deleted_at=? where id='meet_one'").bind(now+2).run();
    expect((await dashboard(db,'user_mcp')).cards).toHaveLength(0);
  });
  it('shares editable memories across authorized connections, keeps project boundaries and drops deleted notes',async()=>{
    const writer=await mint(['write']);
    const reader=await mint();
    const isolated=await mint(['workspace']);
    const memory={topic:'Tulip',category:'decision',text:'Launch on Friday',project:'Eavesy'};
    expect(await error(writer.token,'remember',memory)).toContain('off');
    expect((await mode(reader.id,'remember')).status).toBe(403);
    expect((await mode(isolated.id,'recall')).status).toBe(403);
    expect(await error(isolated.token,'agent_context',{query:'Tulip'})).toBeTruthy();
    actor.userId='user_other';
    expect((await mode(writer.id,'remember')).status).toBe(404);
    const other=await mint();
    actor.userId='user_mcp';
    expect((await mode(writer.id,'remember')).status).toBe(200);
    expect(await error(writer.token,'remember',{...memory,text:'password: do not save'})).toBeTruthy();
    const saved=await call(writer.token,'remember',memory);
    expect(saved.id).toMatch(/^cap_/);
    expect(await call(writer.token,'remember',memory)).toMatchObject({id:saved.id,already_saved:true});
    const recall=()=>call(reader.token,'agent_context',{query:'Tulip',project:'Eavesy'});
    expect((await recall()).memories).toMatchObject([{id:saved.id,category:'decision',text:memory.text,saved_by:'Claude'}]);
    expect((await call(other.token,'agent_context',{query:'Tulip'})).memories).toEqual([]);
    expect(await error(reader.token,'update_note',{id:saved.id,text:'overwrite'})).toBeTruthy();
    expect((await call(reader.token,'agent_context',{query:'Standup'})).actions[0].text).toBe('Ship the cask');
    await testEnv.DB.prepare('UPDATE captures SET transcript=? WHERE id=?').bind('Launch on Monday',saved.id).run();
    expect((await recall()).memories[0].text).toBe('Launch on Monday');
    await testEnv.DB.prepare('UPDATE captures SET deleted_at=? WHERE id=?').bind(Date.now(),saved.id).run();
    expect((await recall()).memories).toEqual([]);
    expect(await error(writer.token,'remember',memory)).toContain('changed or removed');
    expect((await mode(writer.id,'manual')).status).toBe(200);
    expect(await error(writer.token,'remember',memory)).toContain('off');
    expect(await error(writer.token,'agent_context',{query:'Tulip'})).toContain('off');
    const history=String((await row('SELECT agent_activity FROM mcp_tokens WHERE id=?',writer.id))?.agent_activity);
    expect(history).toContain('remember');
    expect(history).not.toMatch(/Friday|Tulip|password/);
  });

  // D1 refuses a LIKE pattern over 50 bytes, which an ordinary sentence passes.
  it('take a question of any allowed length', async () => {
    const writer = await mint(['write']);
    expect((await mode(writer.id, 'remember')).status).toBe(200);
    const saved = await call(writer.token, 'remember', { topic: 'Navigation', category: 'decision', text: 'Keep 100% of the filters visible' });
    for (const query of ['Eavesy usability, navigation and note capture problems', 'navigation '.repeat(18).trim(), 'ナビゲーションと使いやすさの改善 NAVIGATION']) {
      expect((await call(writer.token, 'agent_context', { query })).memories).toMatchObject([{ id: saved.id }]);
    }
    // The words are matched as written: % and _ are not wildcards.
    expect((await call(writer.token, 'agent_context', { query: '100% of' })).memories).toMatchObject([{ id: saved.id }]);
    expect((await call(writer.token, 'agent_context', { query: '1_0%' })).memories).toEqual([]);
    // A topic is named by whole words: the letters of "API" are in "capital", the topic is not.
    const api = await call(writer.token, 'remember', { topic: 'API', category: 'decision', text: 'Version it in the path' });
    expect((await call(writer.token, 'agent_context', { query: 'capital raise' })).memories).toEqual([]);
    expect((await call(writer.token, 'agent_context', { query: 'our API, and who calls it' })).memories).toMatchObject([{ id: api.id }]);
    // A short question needs all of its words: sharing one is not the same subject.
    expect((await call(writer.token, 'agent_context', { query: 'path lighting' })).memories).toEqual([]);
    expect((await call(writer.token, 'agent_context', { query: 'version path' })).memories).toMatchObject([{ id: api.id }]);
    expect(await call(writer.token, 'search_dictations', { query: 'a sentence nobody ever dictated, which is well past fifty bytes' })).toEqual([]);
  });

  it('are hidden from and refused to a read-only connection', async () => {
    const { token } = await mint();
    for (const name of ['save_note', 'update_note', 'update_action_item', 'set_project', 'rename']) {
      const refused = (await rpc(token, name, {})).result;
      expect(refused?.isError).toBe(true);
      expect(refused?.content?.[0]?.text).toContain('needs write access');
    }
    expect(await row(`SELECT title FROM meetings WHERE id = 'meet_one'`)).toEqual({ title: 'Standup' });
  });

  it('save a note that search, get and the user’s Macs can read', async () => {
    const { token } = await mint(['write']);
    const saved = await call(token, 'save_note', { text: '## Launch plan\n\n- Ship Friday', project: 'eavesy' });
    expect(saved).toEqual({ id: expect.stringMatching(/^cap_/), kind: 'note', title: 'Launch plan', project: 'Eavesy', created_at: expect.any(String), updated_at: expect.any(String), url: `https://eavesy.com/app/captures/${String(saved.id)}`, saved_by: expect.any(String), saved_by_this_connection: true });
    expect(await row('SELECT app_name FROM captures WHERE id = ?', saved.id)).toEqual({ app_name: saved.saved_by });
    expect(await row('SELECT kind, source, title, transcript, folder_id, device_id, client_capture_id, r2_key FROM captures WHERE id = ?', saved.id)).toEqual({
      kind: 'note',
      source: 'web',
      title: 'Launch plan',
      transcript: '## Launch plan\n\n- Ship Friday',
      folder_id: 'p1',
      device_id: null,
      client_capture_id: null,
      r2_key: `users/user_mcp/captures/${saved.id}.md`,
    });
    expect(await (await testEnv.AUDIO_BUCKET.get(`users/user_mcp/captures/${saved.id}.md`))?.text()).toBe('## Launch plan\n\n- Ship Friday');
    expect(await call(token, 'get', { id: saved.id })).toMatchObject({ kind: 'note', text: '## Launch plan\n\n- Ship Friday' });
    expect((await call(token, 'search', { query: 'friday', kinds: ['note'] })).items.map((item: { id: string }) => item.id)).toEqual([saved.id]);

    expect((await call(token, 'save_note', { text: 'plain', title: '  My   title ' })).title).toBe('My title');
    expect((await call(token, 'save_note', { text: '#\n\n' + 'x'.repeat(100) })).title).toBe(`${'x'.repeat(79)}…`);
    const day = Math.floor(Date.now() / 86_400_000);
    expect(await row('SELECT count FROM rate_limits WHERE key = ?', `budget:user:capture:user_mcp:${day}`)).toEqual({ count: 3 });
  });

  it('add to or rewrite a note the connection saved, and leave everyone else’s alone', async () => {
    const { token } = await mint(['write']);
    const saved = await call(token, 'save_note', { text: '# Repackify log\n\nFirst pass done.', project: 'eavesy' });
    const read = await call(token, 'get', { id: saved.id });
    expect(read).toMatchObject({ saved_by: saved.saved_by, updated_at: expect.any(String), project: 'Eavesy' });
    // It can tell its own notes from the list alone.
    expect((await call(token, 'recent', { kinds: ['note'], project: 'eavesy' })).items).toEqual([expect.objectContaining({ id: saved.id, saved_by: saved.saved_by })]);

    const added = await call(token, 'update_note', { id: saved.id, text: 'Second pass: checkout audited.' });
    expect(added).toMatchObject({ id: saved.id, kind: 'note', title: 'Repackify log', project: 'Eavesy', saved_by: saved.saved_by, url: saved.url });
    const text = '# Repackify log\n\nFirst pass done.\n\nSecond pass: checkout audited.\n';
    const after = (await row('SELECT transcript, r2_key, app_name, folder_id FROM captures WHERE id = ?', saved.id)) as { transcript: string; r2_key: string };
    expect(after).toMatchObject({ transcript: text, app_name: saved.saved_by, folder_id: 'p1' });
    expect(await (await testEnv.AUDIO_BUCKET.get(after.r2_key))?.text()).toBe(text);
    expect(await testEnv.AUDIO_BUCKET.get(`users/user_mcp/captures/${saved.id}.md`)).toBeNull();
    expect(await call(token, 'get', { id: saved.id })).toMatchObject({ text, updated_at: added.updated_at });

    // A replace only goes through from the text as last read.
    expect(await error(token, 'update_note', { id: saved.id, text: 'rewrite', mode: 'replace' })).toContain('replace needs if_updated_at');
    expect(await error(token, 'update_note', { id: saved.id, text: 'rewrite', mode: 'replace', if_updated_at: read.updated_at })).toContain('Read it again');
    const replaced = await call(token, 'update_note', { id: saved.id, text: '# Repackify log\n\nRewritten.', mode: 'replace', if_updated_at: added.updated_at });
    expect(await call(token, 'get', { id: saved.id })).toMatchObject({ text: '# Repackify log\n\nRewritten.', updated_at: replaced.updated_at });

    // The title was the first line, so a rewrite that changes the first line renames it.
    const renamed = await call(token, 'update_note', { id: saved.id, text: '# Repackify log, week 2\n\nRewritten again.', mode: 'replace', if_updated_at: replaced.updated_at });
    expect(renamed.title).toBe('Repackify log, week 2');
    expect(await row('SELECT title FROM captures WHERE id = ?', saved.id)).toEqual({ title: 'Repackify log, week 2' });
    // A title chosen at save is kept whatever the text becomes.
    const chosen = await call(token, 'save_note', { text: 'first line', title: 'Standing notes' });
    expect((await call(token, 'update_note', { id: chosen.id, text: 'more', mode: 'replace', if_updated_at: (await call(token, 'get', { id: chosen.id })).updated_at })).title).toBe('Standing notes');
    // An append leaves the first line, so the title, as it was.
    expect((await call(token, 'update_note', { id: chosen.id, text: 'and more' })).title).toBe('Standing notes');

    expect(await error(token, 'update_note', { id: 'meet_one', text: 'x' })).toContain('No item has the id');
    expect(await error(token, 'update_note', { id: saved.id, text: '  ' })).toBe('text is required');
    expect(await error(token, 'update_note', { id: saved.id, text: 'x', mode: 'merge' })).toBe('mode must be append or replace');
  });

  it('file a note by the context the agent gives only when exactly one project matches, and say what it did', async () => {
    const { token } = await mint(['write']);
    const folder = (id: string, userId: string, name: string, match: string[], teamId: string | null = null) =>
      testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, match_json, team_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)`)
        .bind(id, userId, name, JSON.stringify(match), teamId).run();
    await testEnv.DB.prepare(`UPDATE folders SET match_json = '["eavesy"]' WHERE id = 'p1'`).run();
    await folder('p_rp', 'user_mcp', 'Repackify', []);
    await folder('p_desk', 'user_mcp', 'Mac app', ['eavesy-desktop']);
    expect((await call(token, 'list_projects', {})).projects).toContainEqual(expect.objectContaining({ name: 'Eavesy', match: ['eavesy'] }));
    const filedUnder = async (id: string) => ((await row('SELECT folder_id FROM captures WHERE id = ?', id)) as { folder_id: string | null }).folder_id;

    // Exact: a match word, or the name of a project that has none, as a whole word, in any case.
    const exact = await call(token, 'save_note', { text: 'a', context: 'repo ~/Developer/eavesy, branch main' });
    expect(exact).toMatchObject({ project: 'Eavesy', project_from_context: true, project_matched_on: 'eavesy' });
    expect(await filedUnder(exact.id)).toBe('p1');
    // The result can be checked by reading the note back.
    expect(await call(token, 'get', { id: exact.id })).toMatchObject({ project: 'Eavesy', saved_by_this_connection: true });
    expect(await call(token, 'save_note', { text: 'b', context: 'Working on REPACKIFY checkout' })).toMatchObject({ project: 'Repackify', project_matched_on: 'Repackify' });
    // A longer word that contains a shorter one is the more exact of the two, not a tie.
    expect(await call(token, 'save_note', { text: 'c', context: 'cwd eavesy-desktop/src' })).toMatchObject({ project: 'Mac app', project_matched_on: 'eavesy-desktop' });

    // Missing: part of a word is no match, and no match means saved unfiled, never refused.
    const missing = await call(token, 'save_note', { text: 'd', context: 'repackifying the garage' });
    expect(missing).toMatchObject({ project: null, note: expect.stringContaining('No project matches') });
    expect(missing.project_from_context).toBeUndefined();
    expect(await filedUnder(missing.id)).toBeNull();

    // Ambiguous: two unrelated projects named in one context. Unfiled, with both named.
    const both = await call(token, 'save_note', { text: 'e', context: 'moving repackify billing into eavesy' });
    expect(both).toMatchObject({
      project: null,
      project_candidates: [{ project: 'Eavesy', matched_on: 'eavesy' }, { project: 'Repackify', matched_on: 'Repackify' }],
      note: expect.stringContaining('more than one project'),
    });
    expect(both.project_from_context).toBeUndefined();
    expect(await filedUnder(both.id)).toBeNull();
    // The user says which, and set_project files it.
    expect(await call(token, 'set_project', { id: both.id, project: 'Repackify' })).toMatchObject({ project: 'Repackify' });
    expect(await filedUnder(both.id)).toBe('p_rp');

    // Duplicate: two projects that answer to the same word (the user's own and one their team shares). Unfiled.
    await testEnv.DB.batch([
      testEnv.DB.prepare(`INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES ('user_lead', 'whisper', 'en', 0, 1, 1)`),
      testEnv.DB.prepare(`INSERT INTO teams (id, name, created_by, created_at, updated_at) VALUES ('team_dup', 'Acme', 'user_lead', 1, 1)`),
      testEnv.DB.prepare(`INSERT INTO team_members (team_id, user_id, role, created_at) VALUES ('team_dup', 'user_lead', 'owner', 1), ('team_dup', 'user_mcp', 'member', 1)`),
    ]);
    await folder('p_team_rp', 'user_lead', 'Repackify', [], 'team_dup');
    const duplicate = await call(token, 'save_note', { text: 'f', context: 'repackify' });
    expect(duplicate).toMatchObject({ project: null, project_candidates: [{ project: 'Repackify' }, { project: 'Repackify' }] });
    expect(await filedUnder(duplicate.id)).toBeNull();

    // Override: a named project wins over any context, with no context fields in the answer; a wrong name is still refused.
    const named = await call(token, 'save_note', { text: 'g', project: 'Eavesy', context: 'repackify' });
    expect(named).toMatchObject({ project: 'Eavesy' });
    expect(named).not.toHaveProperty('project_from_context');
    expect(named).not.toHaveProperty('project_candidates');
    expect(named).not.toHaveProperty('note');
    expect(await filedUnder(named.id)).toBe('p1');
    expect(await error(token, 'save_note', { text: 'h', project: 'nope', context: 'eavesy' })).toContain('No project is named "nope"');

    // No project and no context: a plain unfiled note, with nothing said about filing.
    const plain = await call(token, 'save_note', { text: 'i' });
    expect(plain).toMatchObject({ project: null });
    expect(plain).not.toHaveProperty('note');

    // A project the user cannot see never matches, and a context that is too long or not text is refused before anything is stored.
    await testEnv.DB.prepare(`INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES ('user_x', 'whisper', 'en', 0, 1, 1)`).run();
    await folder('p_x', 'user_x', 'Secret', []);
    expect(await call(token, 'save_note', { text: 'j', context: 'secret' })).toMatchObject({ project: null, note: expect.stringContaining('No project matches') });
    const before = await row(`SELECT count(*) AS n FROM captures WHERE kind = 'note'`);
    expect(await error(token, 'save_note', { text: 'k', context: 'x'.repeat(301) })).toBe('context must be at most 300 characters');
    expect(await error(token, 'save_note', { text: 'k', context: 5 })).toBe('context must be text');
    expect(await row(`SELECT count(*) AS n FROM captures WHERE kind = 'note'`)).toEqual(before);

    // What this test added that the shared reset does not clear.
    await testEnv.DB.batch([
      testEnv.DB.prepare('DELETE FROM captures'),
      testEnv.DB.prepare(`DELETE FROM folders WHERE id IN ('p_rp', 'p_desk', 'p_team_rp', 'p_x')`),
      testEnv.DB.prepare(`DELETE FROM team_members WHERE team_id = 'team_dup'`),
      testEnv.DB.prepare(`DELETE FROM teams WHERE id = 'team_dup'`),
    ]);
  });

  it('know a note’s owner by the connection’s id, not its name', async () => {
    // Two connections, both named "Claude".
    const first = await mint(['write']);
    const second = await mint(['write']);
    const saved = await call(first.token, 'save_note', { text: 'First connection’s log' });
    expect(saved).toMatchObject({ saved_by: 'Claude', saved_by_this_connection: true });
    expect(await row('SELECT saved_by_connection_id, app_name FROM captures WHERE id = ?', saved.id)).toEqual({ saved_by_connection_id: first.id, app_name: 'Claude' });

    // The namesake reads it and sees it is not its own, in get and in a list, and cannot change it.
    expect(await call(second.token, 'get', { id: saved.id })).toMatchObject({ saved_by: 'Claude', saved_by_this_connection: false });
    expect((await call(second.token, 'recent', { kinds: ['note'] })).items).toEqual([expect.objectContaining({ id: saved.id, saved_by_this_connection: false })]);
    expect((await call(second.token, 'search', { query: 'log', kinds: ['note'] })).items).toEqual([expect.objectContaining({ id: saved.id, saved_by_this_connection: false })]);
    expect(await error(second.token, 'update_note', { id: saved.id, text: 'x' })).toContain('not saved by this connection');
    const read = await call(second.token, 'get', { id: saved.id });
    expect(await error(second.token, 'update_note', { id: saved.id, text: 'x', mode: 'replace', if_updated_at: read.updated_at })).toContain('not saved by this connection');
    expect(await row('SELECT transcript FROM captures WHERE id = ?', saved.id)).toEqual({ transcript: 'First connection’s log' });

    // Renamed, the owner still owns it, and a connection that takes its old name gains nothing.
    await testEnv.DB.prepare(`UPDATE mcp_tokens SET name = 'Skydive' WHERE id = ?`).bind(first.id).run();
    expect((await call(first.token, 'recent', { kinds: ['note'] })).items).toEqual([expect.objectContaining({ id: saved.id, saved_by: 'Claude', saved_by_this_connection: true })]);
    expect(await call(first.token, 'update_note', { id: saved.id, text: 'After the rename.' })).toMatchObject({ saved_by: 'Claude', saved_by_this_connection: true });
    expect(await error(second.token, 'update_note', { id: saved.id, text: 'x' })).toContain('not saved by this connection');
    expect(await row('SELECT transcript, app_name, saved_by_connection_id FROM captures WHERE id = ?', saved.id)).toEqual({
      transcript: 'First connection’s log\n\nAfter the rename.\n',
      app_name: 'Claude',
      saved_by_connection_id: first.id,
    });
  });

  it('refuse a note whose owner is unknown, the user’s own notes and a note they edited since', async () => {
    const { token, id: connectionId } = await mint(['write']);
    const insert = (id: string, source: string, appName: string | null, owner: string | null) => testEnv.DB.prepare(
      `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, transcript, transcript_status, app_name, saved_by_connection_id, created_at, updated_at)
       VALUES (?, 'user_mcp', 'note', 'note', ?, 'Mine', ?, 'text/markdown', 4, 'mine', 'complete', ?, ?, 1, 1)`,
    ).bind(id, source, `users/user_mcp/captures/${id}.md`, appName, owner).run();
    // Saved before the owner was recorded, under this very connection's name: it may be a namesake's, so it is refused.
    await insert('cap_legacy', 'web', 'Claude', null);
    // Written by the user on a Mac, and in the web app's note composer.
    await insert('cap_mac', 'mac', null, null);
    await insert('cap_person', 'web', null, null);
    await testEnv.DB.prepare(`UPDATE captures SET note_author = 'person' WHERE id = 'cap_person'`).run();
    // A web note from before either was recorded: the user's or an assistant's, not known which.
    await insert('cap_web', 'web', null, null);
    // Another connection's, and one whose connection has since been removed.
    await insert('cap_other', 'web', 'Claude', 'mcp_someone_else');
    // An owner id on a note that did not come from a connection counts for nothing.
    await insert('cap_forged', 'mac', null, connectionId);

    expect(await call(token, 'get', { id: 'cap_legacy' })).toMatchObject({ saved_by: 'Claude', saved_by_this_connection: false });
    expect(await error(token, 'update_note', { id: 'cap_legacy', text: 'x' })).toContain('before Eavesy recorded which connection');
    expect(await error(token, 'update_note', { id: 'cap_web', text: 'x' })).toContain('before Eavesy recorded');
    expect(await call(token, 'get', { id: 'cap_web' })).toMatchObject({ author_recorded: false });
    expect((await call(token, 'get', { id: 'cap_person' })).author_recorded).toBeUndefined();
    for (const id of ['cap_mac', 'cap_person', 'cap_other', 'cap_forged']) {
      expect(await error(token, 'update_note', { id, text: 'x' })).toContain('not saved by this connection');
    }
    const human = await call(token, 'get', { id: 'cap_mac' });
    expect(human.saved_by).toBeUndefined();
    expect(human.saved_by_this_connection).toBeUndefined();
    expect(await row(`SELECT count(*) AS n FROM captures WHERE transcript = 'mine'`)).toEqual({ n: 6 });
    // A refused call spends none of the day's allowance.
    expect(await row(`SELECT count(*) AS n FROM rate_limits WHERE key LIKE 'budget:user:capture:%'`)).toEqual({ n: 0 });

    // The user edits the agent's note in the web app: a rewrite from the older read is refused, an append still lands after theirs.
    const saved = await call(token, 'save_note', { text: 'Agent draft' });
    const read = await call(token, 'get', { id: saved.id });
    await testEnv.DB.prepare(`UPDATE captures SET transcript = 'Agent draft, fixed by me', updated_at = updated_at + 5000 WHERE id = ?`).bind(saved.id).run();
    expect(await error(token, 'update_note', { id: saved.id, text: 'Rewrite', mode: 'replace', if_updated_at: read.updated_at })).toContain('Read it again');
    expect(await row('SELECT transcript FROM captures WHERE id = ?', saved.id)).toEqual({ transcript: 'Agent draft, fixed by me' });
    await call(token, 'update_note', { id: saved.id, text: 'One more line.' });
    expect(await row('SELECT transcript FROM captures WHERE id = ?', saved.id)).toEqual({ transcript: 'Agent draft, fixed by me\n\nOne more line.\n' });
  });

  it('refuse a note that is empty, too large or for a project that is not there, and store nothing', async () => {
    const { token } = await mint(['write']);
    expect(await error(token, 'save_note', { text: '   ' })).toBe('text is required');
    expect(await error(token, 'save_note', { text: 'x'.repeat(1024 * 1024 + 1) })).toContain('text too large');
    expect(await error(token, 'save_note', { text: 'hi', project: 'nope' })).toContain('No project is named "nope"');
    expect(await error(token, 'save_note', { text: 'hi', title: 'x'.repeat(201) })).toBe('title must be at most 200 characters');
    expect(await row(`SELECT count(*) AS n FROM captures WHERE kind = 'note'`)).toEqual({ n: 0 });
    expect(await row(`SELECT count(*) AS n FROM rate_limits WHERE key LIKE 'budget:user:capture:%'`)).toEqual({ n: 0 });

    const day = Math.floor(Date.now() / 86_400_000);
    await testEnv.DB.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 300, ?)')
      .bind(`budget:user:capture:user_mcp:${day}`, (day + 1) * 86_400_000).run();
    expect(await error(token, 'save_note', { text: 'one more' })).toContain('today’s limit');
    expect(await row(`SELECT count(*) AS n FROM captures WHERE kind = 'note'`)).toEqual({ n: 0 });
  });

  it('mark an action item done by the index get_action_items gives, and refuse a stale one', async () => {
    const { token } = await mint(['write']);
    const open = (await call(token, 'get_action_items', {})).items;
    expect(open.map((item: { index: number; text: string }) => [item.index, item.text])).toEqual([[0, 'Ship the cask'], [2, 'Email Ada']]);

    expect(await call(token, 'update_action_item', { meeting_id: 'meet_one', index: 2, completed: true, text: 'Email Ada' })).toEqual({
      meeting_id: 'meet_one',
      index: 2,
      text: 'Email Ada',
      owner: 'Will',
      completed: true,
    });
    const stored = await row(`SELECT action_items_json, user_edited_at FROM summaries WHERE id = 'sum_one'`) as { action_items_json: string; user_edited_at: number };
    expect(JSON.parse(stored.action_items_json)).toEqual([
      { text: 'Ship the cask', completed: false },
      'not an item',
      { text: 'Email Ada', owner: 'Will', completed: true },
    ]);
    expect(stored.user_edited_at).toBeGreaterThan(0);

    // Already open: nothing is written, so the brief isn't marked as edited.
    await testEnv.DB.prepare(`UPDATE summaries SET user_edited_at = NULL WHERE id = 'sum_one'`).run();
    expect((await call(token, 'update_action_item', { meeting_id: 'meet_one', index: 0, completed: false })).completed).toBe(false);
    expect(await row(`SELECT user_edited_at FROM summaries WHERE id = 'sum_one'`)).toEqual({ user_edited_at: null });
    await testEnv.DB.prepare(`UPDATE summaries SET user_edited_at = 1 WHERE id = 'sum_one'`).run();
    expect((await call(token, 'get_action_items', { status: 'completed' })).items.map((item: { index: number }) => item.index)).toEqual([2]);

    expect(await error(token, 'update_action_item', { meeting_id: 'meet_one', index: 0, completed: true, text: 'Ship the boat' }))
      .toContain('action item 0 reads "Ship the cask" now');
    expect(await error(token, 'update_action_item', { meeting_id: 'meet_one', index: 1, completed: true })).toBe('that recording has no action item 1');
    expect(await error(token, 'update_action_item', { meeting_id: 'meet_one', index: 9, completed: true })).toBe('that recording has no action item 9');
    expect(await error(token, 'update_action_item', { meeting_id: 'meet_one', index: 1.5, completed: true })).toBe('index must be a whole number from 0');
    expect(await error(token, 'update_action_item', { meeting_id: 'meet_one', index: 0, completed: 'yes' })).toBe('completed must be true or false');
    expect(await error(token, 'update_action_item', { meeting_id: 'meet_theirs', index: 0, completed: true })).toContain('No recording with a summary has the id "meet_theirs"');
    expect(JSON.parse((await row(`SELECT action_items_json AS j FROM summaries WHERE id = 'sum_theirs'`) as { j: string }).j)[0].completed).toBe(false);
  });

  it('file a recording or capture under a project and take it out again', async () => {
    const { token } = await mint(['write']);
    expect(await call(token, 'set_project', { id: 'meet_one', project: 'eavesy' })).toEqual({ id: 'meet_one', kind: 'meeting', project: 'Eavesy' });
    expect(await row(`SELECT folder_id FROM meetings WHERE id = 'meet_one'`)).toEqual({ folder_id: 'p1' });
    // The cleaned transcript names the project, so it is rebuilt.
    expect(await staleCopyDropped()).toBe(true);
    expect(await call(token, 'set_project', { id: 'cap_shot', project: 'Eavesy' })).toEqual({ id: 'cap_shot', kind: 'image', project: 'Eavesy' });
    expect(await call(token, 'set_project', { id: 'meet_one', project: null })).toEqual({ id: 'meet_one', kind: 'meeting', project: null });
    expect(await row(`SELECT folder_id FROM meetings WHERE id = 'meet_one'`)).toEqual({ folder_id: null });

    expect(await error(token, 'set_project', { id: 'dict_one', project: 'Eavesy' })).toContain('dictations have no project');
    expect(await error(token, 'set_project', { id: 'meet_one', project: 'nope' })).toContain('No project is named "nope"');
    expect(await error(token, 'set_project', { id: 'meet_one', project: '' })).toContain('project must be a project name, or null');
    expect(await error(token, 'set_project', { id: 'meet_theirs', project: 'Eavesy' })).toContain('No item has the id "meet_theirs"');
    expect(await row(`SELECT folder_id FROM meetings WHERE id = 'meet_theirs'`)).toEqual({ folder_id: null });
  });

  it('rename a recording, dictation or capture, and nothing of anyone else’s', async () => {
    const { token } = await mint(['write']);
    expect(await call(token, 'rename', { id: 'meet_one', title: 'Daily  standup' })).toEqual({ id: 'meet_one', kind: 'meeting', title: 'Daily standup' });
    expect(await staleCopyDropped()).toBe(true);
    expect(await call(token, 'rename', { id: 'dict_one', title: 'Ship note' })).toEqual({ id: 'dict_one', kind: 'dictation', title: 'Ship note' });
    expect(await call(token, 'rename', { id: 'cap_shot', title: 'Pricing page' })).toEqual({ id: 'cap_shot', kind: 'image', title: 'Pricing page' });
    expect(await row(`SELECT title FROM captures WHERE id = 'cap_shot'`)).toEqual({ title: 'Pricing page' });

    expect(await error(token, 'rename', { id: 'meet_one', title: ' ' })).toBe('title is required');
    expect(await error(token, 'rename', { id: 'meet_one', title: 'x'.repeat(201) })).toBe('title must be at most 200 characters');
    expect(await error(token, 'rename', { id: 'meet_theirs', title: 'Mine now' })).toContain('No item has the id "meet_theirs"');
    expect(await row(`SELECT title FROM meetings WHERE id = 'meet_theirs'`)).toEqual({ title: 'Theirs' });
  });
});

describe('MCP prompts', () => {
  const rpc = async (token: string, method: string, params?: unknown) =>
    (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
      mcpEnv(),
    )).json<{
      result?: {
        capabilities?: Record<string, unknown>;
        prompts?: { name: string; title: string; description: string; arguments: unknown[] }[];
        messages?: { role: string; content: { type: string; text: string } }[];
      };
      error?: { message: string };
    }>();

  beforeEach(async () => {
    const now = Date.now();
    await testEnv.DB.prepare(
      `INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at)
       VALUES ('user_other', 'whisper', 'en', 0, ?, ?)`,
    ).bind(now, now).run();
    await testEnv.DB.prepare(
      `INSERT INTO saved_prompts (id, user_id, name, slug, body, created_at, updated_at) VALUES
       ('prm_1', 'user_mcp', 'Triage tickets', 'triage-tickets', 'Search every support ticket.
Then debug each one.', ?, ?),
       ('prm_2', 'user_mcp', 'Focus', 'focus', 'Look at {{details}} first.', ?, ?),
       ('prm_3', 'user_other', 'Not yours', 'not-yours', 'Secret', ?, ?)`,
    ).bind(now, now, now, now, now, now).run();
  });

  afterEach(async () => {
    await testEnv.DB.prepare('DELETE FROM saved_prompts').run();
  });

  it('are offered at initialize and listed by slug, only the caller’s own', async () => {
    const { token } = await mint();
    expect((await rpc(token, 'initialize', { protocolVersion: '2025-06-18' })).result?.capabilities)
      .toMatchObject({ prompts: { listChanged: false } });
    expect((await rpc(token, 'prompts/list')).result?.prompts).toEqual([
      { name: 'focus', title: 'Focus', description: 'Look at {{details}} first.', arguments: [{ name: 'details', description: 'Anything to add for this run', required: false }] },
      { name: 'triage-tickets', title: 'Triage tickets', description: 'Search every support ticket.', arguments: [{ name: 'details', description: 'Anything to add for this run', required: false }] },
    ]);
  });

  it('give the prompt text with the details filled in, and count the use', async () => {
    const { token } = await mint();
    const got = (await rpc(token, 'prompts/get', { name: 'triage-tickets', arguments: { details: 'only billing' } })).result;
    expect(got?.messages).toEqual([{ role: 'user', content: { type: 'text', text: 'Search every support ticket.\nThen debug each one.\n\nonly billing' } }]);
    const slotted = (await rpc(token, 'prompts/get', { name: 'focus', arguments: { details: 'auth' } })).result;
    expect(slotted?.messages?.[0]?.content.text).toBe('Look at auth first.');
    const used = await testEnv.DB.prepare(`SELECT use_count FROM saved_prompts WHERE id = 'prm_1'`).first<{ use_count: number }>();
    expect(used?.use_count).toBe(1);
  });

  it('stay hidden from a connection without read access', async () => {
    const { token } = await mint();
    await testEnv.DB.prepare(`UPDATE mcp_tokens SET scopes_json = '["write"]'`).run();
    expect((await rpc(token, 'prompts/list')).result?.prompts).toEqual([]);
    expect((await rpc(token, 'prompts/get', { name: 'focus' })).error?.message).toContain('can’t read your prompts');
    expect((await rpc(token, 'prompts/get', { name: 'nope' })).error?.message).toContain('can’t read your prompts');
    const counted = await testEnv.DB.prepare(`SELECT use_count FROM saved_prompts WHERE id = 'prm_2'`).first<{ use_count: number }>();
    expect(counted?.use_count).toBe(0);
  });

  it('refuse another user’s prompt and one that doesn’t exist', async () => {
    const { token } = await mint();
    expect((await rpc(token, 'prompts/get', { name: 'not-yours' })).error?.message).toContain('No saved prompt');
    expect((await rpc(token, 'prompts/get', { name: 'nope' })).error?.message).toContain('No saved prompt');
  });
});

describe('MCP messages to the human', () => {
  const blocks = async (token: string, name: string, args: Record<string, unknown>) => {
    const response = await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      mcpEnv(),
    );
    return (await response.json<{ result: { content: { type: string; text?: string }[] } }>()).result.content;
  };
  const call = async (token: string, name: string, args: Record<string, unknown>) => {
    const body = await (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      mcpEnv(),
    )).json<{ result?: { isError?: boolean; content?: { text: string }[] }; error?: { message: string } }>();
    if (body.result?.isError) return { error: body.result.content?.[0]?.text ?? '' };
    return body.error ? { error: body.error.message } : (JSON.parse(body.result?.content?.[0]?.text ?? 'null') as Record<string, unknown>);
  };
  const db = () => drizzle(testEnv.DB, { schema });

  afterEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare('DELETE FROM agent_messages'),
      testEnv.DB.prepare('DELETE FROM agent_listeners'),
      testEnv.DB.prepare('DELETE FROM rate_limits'),
    ]);
  });

  it('check the Mac only with Mac access, and say when cloud access is off', async () => {
    const plain = await mint(['read', 'write']);
    expect(await call(plain.token, 'mac_check', {})).toEqual({ error: expect.stringContaining("access to the user's Mac") });
    const linked = await mint(['mac']);
    expect(linked.scopes).toEqual(['read', 'mac']);
    expect(await call(linked.token, 'mac_check', {})).toEqual({ status: 'not_enabled' });
  });

  it('ask for a Mac app only with Mac access, and hand on what the Mac says', async () => {
    const plain = await mint(['read', 'write']);
    const ask = { app: 'Linear', goal: 'Read my issues' };
    expect(await call(plain.token, 'mac_propose', ask)).toEqual({ error: expect.stringContaining("access to the user's Mac") });
    const linked = await mint(['mac']);
    expect(await call(linked.token, 'mac_propose', ask)).toEqual({ error: expect.stringContaining('Cloud access is off') });
    const at = Date.now();
    await testEnv.DB.batch([
      testEnv.DB.prepare("INSERT INTO devices(id,user_id,name,platform,root_folder_path,last_seen_at,created_at) VALUES ('mac-link','user_mcp','Mac','macos','/',?,?)").bind(at, at),
      testEnv.DB.prepare("INSERT INTO device_tokens(id,user_id,device_id,name,token_hash,created_at) VALUES ('t-mac-link','user_mcp','mac-link','Mac','h-mac-link',?)").bind(at),
    ]);
    try {
      await joinLink(db(), 'user_mcp', 'mac-link', true);
      /** Calls a tool while the Mac answers it, and returns what the Mac was passed and the call's result. */
      const answered = async (name: string, args: Record<string, unknown>, result: Record<string, unknown>) => {
        const reply = blocks(linked.token, name, args);
        for (let tries = 0; tries < 200; tries++) {
          const [request] = await takeRequests(db(), 'user_mcp', 'mac-link', true);
          if (request) {
            await finishRequest(db(), 'user_mcp', 'mac-link', request.id, { status: 'done', result: { job: request.id, ...result } });
            return { passed: request.args, content: await reply };
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error(`the Mac was never asked: ${JSON.stringify(await reply)}`);
      };
      const proposed = await answered('mac_propose', { ...ask, approve: true }, { state: 'awaiting_user' });
      expect(proposed.passed).toEqual(ask);
      const { job } = JSON.parse(proposed.content[0].text ?? '');
      // A picture comes as its own block, not as text.
      const picture = { data: 'QUJD', mimeType: 'image/jpeg', width: 4, height: 3 };
      const looked = await answered('mac_look', { job, part: null }, { state: 'ready', untrustedPicture: picture });
      expect(looked.passed).toEqual({ job });
      expect(JSON.parse(looked.content[0].text ?? '')).toMatchObject({ state: 'ready', picture: { width: 4, height: 3 } });
      expect(looked.content[0].text).not.toContain('QUJD');
      expect(looked.content.slice(1)).toEqual([{ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }]);
      // An arrow on the screen goes over the link too.
      const revision = crypto.randomUUID();
      const pointed = await answered('mac_point', { job, revision, secret: 0, note: 'Copy this key', until: 'copied', value: 'x' }, { state: 'pointing' });
      expect(pointed.passed).toEqual({ job, revision, secret: 0, note: 'Copy this key', until: 'copied' });
      expect(await call(linked.token, 'mac_act', { job, value: 'x'.repeat(20_000) })).toEqual({ error: expect.stringContaining('too long') });
    } finally {
      await leaveLink(db(), 'user_mcp', 'mac-link');
      await testEnv.DB.batch([
        testEnv.DB.prepare("DELETE FROM mac_requests WHERE user_id = 'user_mcp'"),
        testEnv.DB.prepare("DELETE FROM device_tokens WHERE id = 't-mac-link'"),
        testEnv.DB.prepare("DELETE FROM devices WHERE id = 'mac-link'"),
      ]);
    }
  });

  it('say the Mac is offline at once when none is listening', async () => {
    const { token } = await mint();
    expect(await call(token, 'ask_human', { question: 'Ship it?' })).toEqual({ status: 'mac_offline' });
    expect(await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM agent_messages').first('n')).toBe(0);
  });

  it('keep nothing for someone who never turned messages on', async () => {
    const { token } = await mint();
    expect(await call(token, 'send_to_human', { text: 'Done.' })).toEqual({ status: 'not_enabled' });
    expect(await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM agent_messages').first('n')).toBe(0);
  });

  it('queue a message for a Mac that comes back, under the connection’s name', async () => {
    const { token } = await mint();
    await testEnv.DB.prepare("INSERT INTO agent_listeners (device_id, user_id, seen_at) VALUES ('mac-a', 'user_mcp', ?)").bind(Date.now() - 60 * 60 * 1000).run();
    expect(await call(token, 'send_to_human', { text: 'The report is ready.', spoken: 'Report ready.' })).toMatchObject({ status: 'queued' });
    const { items } = await pollForDevice(db(), 'user_mcp', 'mac-a');
    expect(items).toEqual([expect.objectContaining({ kind: 'send', source: 'Claude', text: 'The report is ready.', spoken: 'Report ready.' })]);
    expect(await call(token, 'send_to_human', {})).toEqual({ error: 'text is required' });
  });

  it('refuse once too many wait, without spending the connection’s rate limit', async () => {
    const { token } = await mint();
    await pollForDevice(db(), 'user_mcp', 'mac-a');
    const now = Date.now();
    for (let i = 0; i < 20; i += 1) {
      await testEnv.DB.prepare(
        "INSERT INTO agent_messages (id, user_id, mcp_token_id, source, kind, text, status, created_at, expires_at) VALUES (?, 'user_mcp', 't', 'x', 'send', 'hi', 'pending', ?, ?)",
      ).bind(`m${i}`, now, now + 60_000).run();
    }
    expect(await call(token, 'send_to_human', { text: 'One more.' })).toEqual({ error: expect.stringContaining('Too many messages') });
    expect(await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE key LIKE 'mcp-human:%'").first('n')).toBe(0);
  });

  it('return the answer typed on the Mac to the call that asked', async () => {
    const { token } = await mint();
    await pollForDevice(db(), 'user_mcp', 'mac-a');
    const asking = call(token, 'ask_human', { question: 'Flag or not?', choices: ['flag', 'no flag'], timeout_sec: 30 });
    let id: string | undefined;
    for (let i = 0; i < 50 && !id; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      id = (await pollForDevice(db(), 'user_mcp', 'mac-a')).waiting[0];
    }
    expect(id).toBeDefined();
    expect(await resolveForDevice(db(), 'user_mcp', 'mac-a', id!, { status: 'answered', text: 'no flag' })).toBe(true);
    expect(await asking).toEqual({ status: 'answered', text: 'no flag' });
  });
});

describe('MCP feedback from agents', () => {
  const call = async (token: string, args: Record<string, unknown>) => {
    const body = await (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'report_feedback', arguments: args } }),
      }),
      mcpEnv(),
    )).json<{ result?: { content?: { text: string }[]; isError?: boolean }; error?: { message: string } }>();
    if (body.error) return { error: body.error.message };
    if (body.result?.isError) {
      const text = body.result.content?.[0]?.text ?? '';
      return text.includes('needs read access') ? { refused: text } : { error: text };
    }
    return JSON.parse(body.result?.content?.[0]?.text ?? 'null') as Record<string, unknown>;
  };
  const stored = () => testEnv.DB.prepare('SELECT * FROM agent_feedback ORDER BY created_at').all<Record<string, unknown>>().then((r) => r.results);
  const report = { kind: 'poor_prompt', prompt: 'triage', explanation: 'It never says what to do with tickets already fixed.', suggested_rewrite: 'Search every open ticket.' };

  beforeEach(async () => {
    const now = Date.now();
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at) VALUES ('user_other', 'whisper', 'en', 0, ?, ?)`,
      ).bind(now, now),
      testEnv.DB.prepare(
        `INSERT INTO saved_prompts (id, user_id, name, slug, body, created_at, updated_at) VALUES
         ('prm_mine', 'user_mcp', 'Triage', 'triage', 'Search every ticket.', 1, 5),
         ('prm_theirs', 'user_other', 'Theirs', 'theirs', 'Secret', 1, 1)`,
      ),
      testEnv.DB.prepare(
        `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, created_at, updated_at)
         VALUES ('cap_note', 'user_mcp', 'note', 'note', 'web', 'Pricing notes', 'users/user_mcp/captures/cap_note.md', 'text/markdown', 3, ?, ?),
                ('cap_theirs', 'user_other', 'note', 'note', 'web', 'Theirs', 'users/user_other/captures/cap_theirs.md', 'text/markdown', 3, ?, ?)`,
      ).bind(now, now, now, now),
    ]);
  });

  afterEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare('DELETE FROM agent_feedback'),
      testEnv.DB.prepare('DELETE FROM saved_prompts'),
      testEnv.DB.prepare('DELETE FROM captures'),
      testEnv.DB.prepare('DELETE FROM rate_limits'),
    ]);
  });

  it('keep a report on a saved prompt from a read-only connection, under its name, without changing the prompt', async () => {
    const { id, token } = await mint();
    const result = await call(token, report);
    expect(result).toMatchObject({ status: 'recorded', id: expect.stringMatching(/^afb_/) });
    expect(await stored()).toEqual([expect.objectContaining({
      user_id: 'user_mcp', mcp_token_id: id, source: 'Claude', kind: 'poor_prompt', target_type: 'prompt', target_id: 'prm_mine',
      target_label: 'Triage', target_version: 5, suggested_rewrite: 'Search every open ticket.', status: 'new',
    })]);
    expect(await testEnv.DB.prepare(`SELECT body FROM saved_prompts WHERE id = 'prm_mine'`).first('body')).toBe('Search every ticket.');
    // Never turned into a message the Mac reads aloud.
    expect(await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM agent_messages').first('n')).toBe(0);
  });

  it('count the same report sent again once, whatever its case or spacing', async () => {
    const { token } = await mint();
    expect((await call(token, report)).status).toBe('recorded');
    expect((await call(token, { ...report, prompt: '/triage', explanation: `  ${report.explanation.toUpperCase()} ` })).status).toBe('duplicate');
    expect(await stored()).toHaveLength(1);
  });

  it('keep a typo in a capture, named by its id', async () => {
    const { token } = await mint();
    const result = await call(token, { kind: 'typo', item_id: 'cap_note', excerpt: 'Cloudfare', explanation: 'Misspelt.', suggested_rewrite: 'Cloudflare' });
    expect(result.status).toBe('recorded');
    expect(await stored()).toEqual([expect.objectContaining({ target_type: 'capture', target_id: 'cap_note', target_label: 'Pricing notes', target_version: null, excerpt: 'Cloudfare' })]);
  });

  it('never reach another user’s prompt or item, and say not found either way', async () => {
    const { token } = await mint();
    expect((await call(token, { ...report, prompt: 'theirs' })).error).toContain('No saved prompt is called theirs');
    expect((await call(token, { ...report, prompt: 'prm_theirs' })).error).toContain('No saved prompt');
    expect((await call(token, { kind: 'typo', item_id: 'cap_theirs', explanation: 'x' })).error).toContain('No item has the id "cap_theirs"');
    expect((await call(token, { kind: 'typo', item_id: 'cap_nothing', explanation: 'x' })).error).toContain('No item has the id "cap_nothing"');
    expect(await stored()).toEqual([]);
  });

  it('refuse a malformed report before counting it', async () => {
    const { token } = await mint();
    expect((await call(token, { ...report, kind: 'rant' })).error).toContain('kind must be one of');
    expect((await call(token, { ...report, explanation: ' ' })).error).toContain('explanation is required');
    expect((await call(token, { ...report, explanation: 'x'.repeat(1_001) })).error).toContain('at most 1000');
    expect((await call(token, { ...report, item_id: 'cap_note' })).error).toContain('exactly one of prompt');
    expect((await call(token, { kind: 'typo', explanation: 'x' })).error).toContain('exactly one of prompt');
    expect((await call(token, { kind: 'typo', item_id: 'cap_note', explanation: 'x', suggested_rewrite: 'y'.repeat(1_001) })).error).toContain('at most 1000');
    expect(await stored()).toEqual([]);
    expect(await testEnv.DB.prepare(`SELECT COUNT(*) AS n FROM rate_limits WHERE key LIKE 'mcp-feedback:%'`).first('n')).toBe(0);
  });

  it('are refused to a connection without read access', async () => {
    const { token } = await mint();
    await testEnv.DB.prepare(`UPDATE mcp_tokens SET scopes_json = '["write"]'`).run();
    expect((await call(token, report)).refused).toContain('needs read access');
    expect(await stored()).toEqual([]);
  });

  it('stop a connection that sends too many in an hour', async () => {
    const { id, token } = await mint();
    const hour = Math.floor(Date.now() / 3_600_000);
    await testEnv.DB.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 20, ?)')
      .bind(`mcp-feedback:${id}:${hour}`, (hour + 1) * 3_600_000).run();
    expect((await call(token, report)).error).toContain('too many reports');
    expect(await stored()).toEqual([]);
  });

  it('say there are enough once a prompt has many open reports, and take more once they are dealt with', async () => {
    const { token } = await mint();
    const now = Date.now();
    await testEnv.DB.batch(Array.from({ length: 20 }, (_, i) => testEnv.DB.prepare(
      `INSERT INTO agent_feedback (id, user_id, mcp_token_id, source, kind, target_type, target_id, target_label, explanation, status, dedupe_key, created_at)
       VALUES (?, 'user_mcp', 'other', 'Other', 'typo', 'prompt', 'prm_mine', 'Triage', 'x', 'new', ?, ?)`,
    ).bind(`afb_old_${i}`, `key_${i}`, now)));
    expect((await call(token, report)).status).toBe('full');
    await testEnv.DB.prepare(`UPDATE agent_feedback SET status = 'dismissed' WHERE id = 'afb_old_0'`).run();
    expect((await call(token, report)).status).toBe('recorded');
  });
});

describe('MCP tool results and transport', () => {
  const post = (token: string, body: unknown, headers: Record<string, string> = {}) =>
    mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify(body),
      }),
      mcpEnv(),
    );
  type Tool = { name: string; title?: string; annotations?: Record<string, unknown> };
  const listTools = async (token: string) =>
    ((await (await post(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()) as { result: { tools: Tool[] } }).result.tools;
  const callTool = async (token: string, name: string, args: Record<string, unknown> = {}) =>
    (await (await post(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()) as {
      result?: { isError?: boolean; content?: { text: string }[] };
      error?: { code: number; message: string };
    };

  it('hand a failed tool call back as a result flagged isError, and only an unknown tool as a protocol error', async () => {
    const { token } = await mint();
    const failed = await callTool(token, 'get', {});
    expect(failed.error).toBeUndefined();
    expect(failed.result?.isError).toBe(true);
    expect(failed.result?.content).toEqual([{ type: 'text', text: 'id is required' }]);
    const missing = await callTool(token, 'get', { id: 'nope' });
    expect(missing.result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('No item has the id "nope"') }] });

    const unknown = await callTool(token, 'no_such_tool');
    expect(unknown.result).toBeUndefined();
    expect(unknown.error).toEqual({ code: -32602, message: expect.stringMatching(/^Unknown tool: no_such_tool/) });
  });

  it('hide the legacy tools from the list but still answer them, and give every listed tool a title', async () => {
    const { token } = await mint(['write']);
    const tools = await listTools(token);
    const names = tools.map((tool) => tool.name);
    for (const legacy of ['search_library', 'search_meetings', 'get_meeting', 'recent_meetings', 'search_dictations']) {
      expect(names).not.toContain(legacy);
    }
    expect(names).toContain('search_transcripts');
    for (const tool of tools) {
      expect(tool.title, tool.name).toEqual(expect.any(String));
      expect(tool.title, tool.name).not.toBe('');
      expect(tool.annotations?.title, tool.name).toBe(tool.title);
      // Either a plain read, or it says outright how destructive it is.
      expect(tool.annotations?.readOnlyHint === true || typeof tool.annotations?.destructiveHint === 'boolean', tool.name).toBe(true);
    }

    for (const legacy of ['recent_meetings', 'search_dictations']) {
      const answer = await callTool(token, legacy, legacy === 'search_dictations' ? { query: 'anything' } : {});
      expect(answer.result?.isError, legacy).toBeUndefined();
      expect(JSON.parse(answer.result?.content?.[0]?.text ?? 'null')).toEqual([]);
    }
  });

  it('write results as compact JSON', async () => {
    const { token } = await mint();
    const text = (await callTool(token, 'list_projects')).result?.content?.[0]?.text;
    expect(text).toBe('{"projects":[]}');
  });

  it('answer a message with no id with 202 and no body, and refuse a stream with 405', async () => {
    const { token } = await mint();
    for (const body of [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'tools/list' }]) {
      const response = await post(token, body);
      expect(response.status).toBe(202);
      expect(await response.text()).toBe('');
    }
    const stream = await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } }),
      mcpEnv(),
    );
    expect(stream.status).toBe(405);
    expect(stream.headers.get('allow')).toBe('POST');
    // Without the stream header, a GET still lists the server.
    const listing = await mcpWorker.fetch(new Request('https://mcp.eavesy.com/', { headers: { authorization: `Bearer ${token}` } }), mcpEnv());
    expect(listing.status).toBe(200);
  });

  it('answer a browser’s preflight and let a browser read every MCP response', async () => {
    const preflight = await mcpWorker.fetch(new Request('https://mcp.eavesy.com/', { method: 'OPTIONS' }), mcpEnv());
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization');

    const { token } = await mint();
    expect((await post(token, { jsonrpc: '2.0', id: 1, method: 'ping' })).headers.get('access-control-allow-origin')).toBe('*');
    expect((await post(token, { jsonrpc: '2.0', method: 'notifications/initialized' })).headers.get('access-control-allow-origin')).toBe('*');
    const refused = await mcpWorker.fetch(new Request('https://mcp.eavesy.com/', { method: 'POST', body: '{}' }), mcpEnv());
    expect(refused.status).toBe(401);
    expect(refused.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('name the server at initialize', async () => {
    const { token } = await mint();
    const body = (await (await post(token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json()) as {
      result: { serverInfo: unknown };
    };
    expect(body.result.serverInfo).toEqual({ name: 'eavesy', title: 'Eavesy', version: '0.9.0', websiteUrl: 'https://eavesy.com' });
  });
});

describe('MCP library search without meaning search, and by every word', () => {
  const DAY = 86_400_000;
  const T0 = Date.parse('2026-10-20T12:00:00Z');
  const rpc = async (token: string, name: string, args: Record<string, unknown>) =>
    (await (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      // An AI binding that throws: the meaning step can't run.
      mcpEnv(),
    )).json()) as { result?: { isError?: boolean; content?: { text: string }[] }; error?: unknown };
  const call = async (token: string, name: string, args: Record<string, unknown>) => {
    const body = await rpc(token, name, args);
    expect(body.result?.isError, JSON.stringify(body)).toBeUndefined();
    return JSON.parse(body.result?.content?.[0]?.text ?? 'null');
  };
  const ids = async (token: string, query: string) =>
    ((await call(token, 'search', { query, kinds: ['meeting'] })).items as { id: string }[]).map((item) => item.id);

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await testEnv.DB.prepare(
      `INSERT INTO meetings (id, user_id, title, description, started_at, source, status, agent_transcript_md, created_at, updated_at)
       VALUES ('m_title', 'user_mcp', 'Acme contract renewal', 'Pricing discussion.', ?, 'desktop', 'complete', NULL, ?, ?),
              ('m_said', 'user_mcp', 'Weekly sync', '', ?, 'desktop', 'complete', '<transcript>
Will: Bump the cask before Friday.
</transcript>', ?, ?)`,
    ).bind(T0, T0, T0, T0 - DAY, T0, T0).run();
  });

  afterEach(async () => {
    await testEnv.DB.batch([testEnv.DB.prepare('DELETE FROM meetings'), testEnv.DB.prepare('DELETE FROM rate_limits')]);
  });

  it('match a query when every word is somewhere in the title, description or what was said', async () => {
    const { token } = await mint();
    expect(await ids(token, 'renewal acme')).toEqual(['m_title']);
    // The words are in different columns.
    expect(await ids(token, 'acme discussion')).toEqual(['m_title']);
    // A recording with only some of the words still comes back, after any with all of them.
    expect(await ids(token, 'acme zebra')).toEqual(['m_title']);
    expect(await ids(token, 'zebra')).toEqual([]);
    // Other forms of a word match: "renewed" finds "renewal", "discussions" finds "discussion".
    expect(await ids(token, 'acme discussions')).toEqual(['m_title']);
    // Recordings are also found by what was said.
    expect(await ids(token, 'bump cask')).toEqual(['m_said']);
    expect(await ids(token, 'cask friday')).toEqual(['m_said']);
  });

  it('give word matches and a note when the day’s search quota is spent', async () => {
    const { token } = await mint();
    const day = Math.floor(Date.now() / DAY);
    await testEnv.DB.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1000, ?)')
      .bind(`budget:user:search:user_mcp:${day}`, (day + 1) * DAY).run();
    const found = await call(token, 'search', { query: 'acme renewal' });
    expect(found.items.map((item: { id: string }) => item.id)).toEqual(['m_title']);
    expect(found.note).toEqual(expect.stringContaining('word matches only'));
    expect(found.note).toContain('today');

    const legacy = await call(token, 'search_meetings', { query: 'acme renewal' });
    expect(legacy.map((meeting: { id: string }) => meeting.id)).toEqual(['m_title']);
  });

  it('give word matches and a note when the model or the index fails, and give the quota back', async () => {
    const { token } = await mint();
    const found = await call(token, 'search', { query: 'acme renewal' });
    expect(found.items.map((item: { id: string }) => item.id)).toEqual(['m_title']);
    expect(found.note).toEqual(expect.stringContaining('unavailable'));
    expect(await testEnv.DB.prepare(`SELECT count(*) AS n FROM rate_limits WHERE key LIKE 'budget:user:search:%' AND count > 0`).first()).toEqual({ n: 0 });
    expect((await call(token, 'search_meetings', { query: 'acme renewal' })).map((meeting: { id: string }) => meeting.id)).toEqual(['m_title']);
  });
});

describe('MCP search reads the time, the kind and the person from the question', () => {
  const DAY = 86_400_000;
  // Monday 00:00 UTC of this week, and of last week: the tests hold on any day they run.
  const today = Math.floor(Date.now() / DAY) * DAY;
  const THIS_WEEK = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY;
  const LAST_WEEK = THIS_WEEK - 7 * DAY;
  let modelCalls = 0;
  const searchEnv = () =>
    ({
      DB: testEnv.DB,
      AUDIO_BUCKET: testEnv.AUDIO_BUCKET,
      AI: { run: async () => { modelCalls += 1; return { data: [Array.from({ length: 1024 }, () => 0.1)] }; } },
      VECTORIZE: { query: async () => ({ matches: [] }) },
    }) as unknown as Parameters<typeof mcpWorker.fetch>[1];
  const call = async (token: string, name: string, args: Record<string, unknown>) => {
    const body = (await (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      searchEnv(),
    )).json()) as { result?: { isError?: boolean; content?: { text: string }[] } };
    expect(body.result?.isError, JSON.stringify(body)).toBeUndefined();
    return JSON.parse(body.result?.content?.[0]?.text ?? 'null') as {
      items: { id: string; excerpt: string | null; summary?: string; recording_type?: string; matched_in?: string[] }[];
      understood?: { words?: string; people?: string[]; since?: string; until?: string; kinds?: string[]; recording_type?: string };
      total: number;
      by_day?: { date: string; count: number }[];
      note?: string;
    };
  };
  const idsOf = (result: { items: { id: string }[] }) => result.items.map((item) => item.id);

  beforeEach(async () => {
    modelCalls = 0;
    const meeting = `INSERT INTO meetings (id, user_id, title, description, started_at, duration_sec, source, status, transcript_kind, speaker_names_json, created_at, updated_at)
       VALUES (?, ?, ?, '', ?, ?, 'desktop', 'complete', ?, ?, ?, ?)`;
    const at = (id: string, user: string, title: string, when: number, seconds: number, kind: string, names: string | null = null) =>
      testEnv.DB.prepare(meeting).bind(id, user, title, when, seconds, kind, names, when, when);
    await testEnv.DB.prepare(`INSERT OR IGNORE INTO users (id, email, created_at, updated_at) VALUES ('user_other', 'other@example.com', 1, 1)`).run();
    await testEnv.DB.batch([
      // Last week: one real meeting, three short voice notes.
      at('m_roadmap', 'user_mcp', 'Roadmap planning', LAST_WEEK + DAY + 3_600_000, 1_800, 'conversation', JSON.stringify({ you: 'Will', them: 'Jake Miller' })),
      at('m_note_a', 'user_mcp', 'Voice note', LAST_WEEK + DAY, 12, 'solo'),
      at('m_note_b', 'user_mcp', 'Voice note', LAST_WEEK + 2 * DAY, 45, 'solo'),
      at('m_note_c', 'user_mcp', 'Voice note', LAST_WEEK + 3 * DAY, 20, 'solo'),
      // An in-person meeting is recorded as one speaker; the device says it is a meeting (set below).
      at('m_pricing_now', 'user_mcp', 'Catch-up', Date.now() - 1_000, 900, 'solo'),
      at('m_pricing_old', 'user_mcp', 'Pricing workshop', LAST_WEEK - 60 * DAY, 2_400, 'conversation'),
      at('m_theirs', 'user_other', 'Pricing with Jake Miller', LAST_WEEK + DAY, 1_800, 'conversation', JSON.stringify({ them: 'Jake Miller' })),
      testEnv.DB.prepare(
        `INSERT INTO summaries (id, meeting_id, tldr, decisions_json, action_items_json, follow_ups_json, open_questions_json, topics_json, mentions_json, generated_by_model, generated_at)
         VALUES ('s_roadmap', 'm_roadmap', 'Agreed the first-quarter roadmap and who owns the importer.', '[]', '[]', '[]', '[]', '[]', '[]', 'test', ?)`,
      ).bind(LAST_WEEK),
      testEnv.DB.prepare(
        `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, speaker_id, text) VALUES
         ('sg_1', 'm_roadmap', 0, 1000, 'them', 'The importer should ship before the billing work.'),
         ('sg_2', 'm_pricing_now', 0, 1000, 'you', 'We priced the team plan at twelve dollars.'),
         ('sg_3', 'm_note_b', 0, 1000, 'you', 'Remember to water the plants.')`,
      ),
    ]);
    await testEnv.DB.prepare(`UPDATE meetings SET kind = 'meeting' WHERE id = 'm_pricing_now'`).run();
  });

  afterEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare('DELETE FROM transcript_segments'),
      testEnv.DB.prepare('DELETE FROM summaries'),
      testEnv.DB.prepare('DELETE FROM meetings'),
      testEnv.DB.prepare('DELETE FROM rate_limits'),
      testEnv.DB.prepare(`DELETE FROM users WHERE id = 'user_other'`),
    ]);
  });

  it('list last week’s meetings, not its voice notes, with each summary, and no model call', async () => {
    const { token } = await mint();
    const found = await call(token, 'search', { query: 'look at the meetings I had last week' });
    expect(idsOf(found)).toEqual(['m_roadmap']);
    expect(found.items[0]).toMatchObject({ recording_type: 'meeting', excerpt: 'Agreed the first-quarter roadmap and who owns the importer.' });
    expect(found.total).toBe(1);
    expect(found.understood).toEqual({
      since: new Date(LAST_WEEK).toISOString(),
      until: new Date(THIS_WEEK - 1).toISOString(),
      kinds: ['meeting'],
      recording_type: 'meeting',
    });
    expect(modelCalls).toBe(0);
    // recent with the filter set gives the same.
    expect(idsOf(await call(token, 'recent', { recording_type: 'meeting', since: new Date(LAST_WEEK).toISOString(), until: new Date(THIS_WEEK - 1).toISOString() }))).toEqual(['m_roadmap']);
    // A week with no meeting in it lists its recordings instead, and says so.
    await testEnv.DB.prepare(`UPDATE meetings SET transcript_kind = 'solo' WHERE id = 'm_roadmap'`).run();
    const none = await call(token, 'search', { query: 'meetings last week', limit: 2 });
    expect(idsOf(none)).toEqual(['m_note_b', 'm_roadmap']);
    expect(none.note).toContain('marked as a meeting');
    expect(none.understood?.recording_type).toBeUndefined();
    await testEnv.DB.prepare(`UPDATE meetings SET transcript_kind = 'conversation' WHERE id = 'm_roadmap'`).run();
    // A short recording the device started as a meeting is one.
    await testEnv.DB.prepare(`UPDATE meetings SET kind = 'meeting' WHERE id = 'm_note_a'`).run();
    expect(idsOf(await call(token, 'search', { query: 'meetings last week' }))).toEqual(['m_roadmap', 'm_note_a']);
  });

  it('list a busy week’s voice recordings by the longest, count them by day, and say so', async () => {
    const { token } = await mint();
    const found = await call(token, 'search', { query: 'look at the voice recordings I had last week', limit: 2 });
    // The two longest of three, newest first.
    expect(idsOf(found)).toEqual(['m_note_c', 'm_note_b']);
    expect(found.items.every((item) => item.recording_type === 'voice_note')).toBe(true);
    expect(found.items[1].excerpt).toBe('Remember to water the plants.');
    expect(found.total).toBe(3);
    expect(found.by_day).toEqual([1, 2, 3].map((n) => ({ date: new Date(LAST_WEEK + n * DAY).toISOString().slice(0, 10), count: 1 })));
    expect(found.note).toContain('2 longest of 3');
    expect(modelCalls).toBe(0);
  });

  it('find what was said with a person in a stretch of time', async () => {
    const { token } = await mint();
    const found = await call(token, 'search', { query: 'what did I talk about with Jake last week' });
    expect(idsOf(found)).toEqual(['m_roadmap']);
    expect(found.understood?.people).toEqual(['jake']);
    expect(found.items[0].matched_in).toEqual(['people']);
    expect(found.items[0].summary ?? found.items[0].excerpt).toContain('first-quarter roadmap');
  });

  it('look for a topic in this week’s meetings only, in any form of the word', async () => {
    const { token } = await mint();
    const found = await call(token, 'search', { query: 'what did my meetings say about pricing this week' });
    // "pricing" finds "priced"; the older workshop is out of range.
    expect(idsOf(found)).toEqual(['m_pricing_now']);
    expect(found.items[0].excerpt).toContain('priced the team plan');
    expect(found.items[0].matched_in).toEqual(['transcript']);
    expect(found.understood).toMatchObject({ words: 'pricing', recording_type: 'meeting' });
    // A filter the caller sets wins over the time in the question.
    const wide = await call(token, 'search', { query: 'pricing this week', since: new Date(LAST_WEEK - 90 * DAY).toISOString() });
    expect(idsOf(wide)).toEqual(['m_pricing_old', 'm_pricing_now']);
  });

  it('look for a name after "with" as plain words when no recording has it whole, and say so', async () => {
    const { token } = await mint();
    // "Billing Importer" is no person, and no recording has those two words together.
    const found = await call(token, 'search', { query: 'what ships with Billing Importer' });
    expect(idsOf(found)).toEqual(['m_roadmap']);
    expect(found.understood?.people).toBeUndefined();
    expect(found.understood?.words).toBe('ships billing importer');
    expect(found.note).toContain('looked for as ordinary words');
  });

  it('follow the guests of a calendar event, and index a recording’s lines once it is complete', async () => {
    const { token } = await mint();
    const now = Date.now();
    await testEnv.DB.batch([
      testEnv.DB.prepare(`INSERT INTO calendar_connections (id, user_id, provider, account_email, refresh_token_encrypted) VALUES ('conn_1', 'user_mcp', 'google', 'me@example.com', 'sealed')`),
      testEnv.DB.prepare(
        `INSERT INTO calendar_events (id, user_id, connection_id, provider_event_id, title, starts_at, ends_at, participants_json)
         VALUES ('cal_1', 'user_mcp', 'conn_1', 'g_1', 'Sync', ?, ?, '[]')`,
      ).bind(now, now),
    ]);
    try {
      await testEnv.DB.prepare(`UPDATE meetings SET calendar_event_id = 'cal_1' WHERE id = 'm_note_a'`).run();
      expect(idsOf(await call(token, 'search', { query: 'with Priya' }))).toEqual([]);
      await testEnv.DB.prepare(`UPDATE calendar_events SET participants_json = ? WHERE id = 'cal_1'`)
        .bind(JSON.stringify([{ name: 'Priya Raman', email: 'priya@example.com' }])).run();
      expect(idsOf(await call(token, 'search', { query: 'with Priya' }))).toEqual(['m_note_a']);

      // Lines that arrive while a recording is being transcribed are indexed when it completes.
      await testEnv.DB.prepare(
        `INSERT INTO meetings (id, user_id, title, description, started_at, source, status, created_at, updated_at)
         VALUES ('m_live', 'user_mcp', 'Untitled', '', ?, 'desktop', 'processing', ?, ?)`,
      ).bind(now, now, now).run();
      await testEnv.DB.prepare(`INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, speaker_id, text) VALUES ('sg_live', 'm_live', 0, 1000, 'you', 'The xylophone budget is approved.')`).run();
      expect(idsOf(await call(token, 'search', { query: 'xylophone' }))).toEqual([]);
      await testEnv.DB.prepare(`UPDATE meetings SET status = 'complete' WHERE id = 'm_live'`).run();
      expect(idsOf(await call(token, 'search', { query: 'xylophone' }))).toEqual(['m_live']);
    } finally {
      await testEnv.DB.prepare(`UPDATE meetings SET calendar_event_id = NULL`).run();
      await testEnv.DB.prepare(`DELETE FROM calendar_events WHERE id = 'cal_1'`).run();
      await testEnv.DB.prepare(`DELETE FROM calendar_connections WHERE id = 'conn_1'`).run();
    }
  });

  it('never match another account’s recordings', async () => {
    const { token } = await mint();
    expect(idsOf(await call(token, 'search', { query: 'pricing with Jake Miller' }))).not.toContain('m_theirs');
    expect(idsOf(await call(token, 'search', { query: 'Jake Miller' }))).toEqual(['m_roadmap']);
  });

  it('keep the index current when a recording is renamed, summarized or deleted', async () => {
    const { token } = await mint();
    await testEnv.DB.prepare(`UPDATE meetings SET title = 'Quarterly zeppelin review' WHERE id = 'm_note_a'`).run();
    expect(idsOf(await call(token, 'search', { query: 'zeppelin' }))).toEqual(['m_note_a']);
    expect(idsOf(await call(token, 'search', { query: 'roadmap' }))).toEqual(['m_roadmap']);
    await testEnv.DB.prepare(`UPDATE summaries SET tldr = 'Talked about the aardvark budget.' WHERE meeting_id = 'm_roadmap'`).run();
    expect(idsOf(await call(token, 'search', { query: 'aardvark' }))).toEqual(['m_roadmap']);
    expect(idsOf(await call(token, 'search', { query: 'first-quarter' }))).toEqual([]);
    await testEnv.DB.prepare(`UPDATE meetings SET deleted_at = 1 WHERE id = 'm_note_a'`).run();
    expect(idsOf(await call(token, 'search', { query: 'zeppelin' }))).toEqual([]);
    await testEnv.DB.prepare(`DELETE FROM meetings WHERE id = 'm_roadmap'`).run();
    expect(await testEnv.DB.prepare(`SELECT count(*) AS n FROM search_docs WHERE item_id IN ('m_roadmap', 'm_note_a')`).first()).toEqual({ n: 0 });
  });

  it('build the index again from nothing with the migration’s own statements, twice over', async () => {
    const { token } = await mint();
    const migration = testEnv.TEST_MIGRATIONS.find((entry) => entry.name.includes('search_index'));
    expect(migration).toBeDefined();
    const before = await testEnv.DB.prepare('SELECT count(*) AS n FROM search_docs').first<{ n: number }>();
    for (let round = 0; round < 2; round += 1) {
      for (const query of migration?.queries ?? []) await testEnv.DB.prepare(query).run();
    }
    expect(await testEnv.DB.prepare('SELECT count(*) AS n FROM search_docs').first()).toEqual(before);
    expect(await testEnv.DB.prepare('SELECT count(*) AS n FROM search_refresh').first()).toEqual({ n: 0 });
    expect(idsOf(await call(token, 'search', { query: 'importer' }))).toEqual(['m_roadmap']);
  });
});

describe('MCP long text', () => {
  const LINES = Array.from({ length: 3_200 }, (_, i) => `Will: sentence number ${String(i).padStart(4, '0')} of a long call.`);
  const FULL = `<transcript>\n${LINES.join('\n')}\n</transcript>`;
  const T0 = Date.parse('2026-10-20T12:00:00Z');
  const rpc = async (token: string, name: string, args: Record<string, unknown>) =>
    (await (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      mcpEnv({}),
    )).json()) as { result?: { isError?: boolean; content?: { text: string }[] } };
  const get = async (token: string, name: string, args: Record<string, unknown>) => {
    const body = await rpc(token, name, args);
    expect(body.result?.isError, JSON.stringify(body)).toBeUndefined();
    return JSON.parse(body.result?.content?.[0]?.text ?? 'null') as Record<string, unknown>;
  };
  const rest = async (token: string, path: string) =>
    (await mcpWorker.fetch(new Request(`https://mcp.eavesy.com/v1${path}`, { headers: { authorization: `Bearer ${token}` } }), mcpEnv({}))).json<Record<string, unknown>>();

  beforeEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO meetings (id, user_id, title, started_at, source, status, agent_transcript_md, transcript_kind, created_at, updated_at)
         VALUES ('m_long', 'user_mcp', 'Long call', ?, 'desktop', 'complete', ?, 'conversation', ?, ?)`,
      ).bind(T0, FULL, T0, T0),
      testEnv.DB.prepare(
        `INSERT INTO transcript_segments (id, meeting_id, start_ms, end_ms, speaker_id, text) VALUES ('seg_long', 'm_long', 0, 1000, 'you', 'raw words')`,
      ),
      testEnv.DB.prepare(
        `INSERT INTO captures (id, user_id, kind, capture_mode, source, title, r2_key, content_type, bytes, transcript, ax_text, context_md, created_at, updated_at)
         VALUES ('cap_long', 'user_mcp', 'note', 'note', 'desktop', 'Long note', 'users/user_mcp/captures/cap_long.md', 'text/markdown', 5, ?, ?, ?, ?, ?)`,
      ).bind('n'.repeat(25_000), 'a'.repeat(20_000), 'c'.repeat(9_000), T0, T0),
    ]);
  });

  afterEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare('DELETE FROM transcript_segments'),
      testEnv.DB.prepare('DELETE FROM captures'),
      testEnv.DB.prepare('DELETE FROM meetings'),
    ]);
  });

  it('page a long transcript by offset until the pages add up to the whole', async () => {
    const { token } = await mint();
    expect(FULL.length).toBeGreaterThan(120_000);
    // The default page is cut short of the whole, and says how to go on.
    const first = await get(token, 'get', { id: 'm_long' });
    expect((first.transcript as string).length).toBeLessThanOrEqual(40_000);
    expect(first).toMatchObject({ transcript_total_chars: FULL.length, next_offset: expect.any(Number), note: expect.stringContaining('offset') });

    let text = '';
    let offset = 0;
    let pages = 0;
    for (;;) {
      const page = await get(token, 'get', { id: 'm_long', offset, max_chars: 50_000 });
      expect(page.transcript_total_chars).toBe(FULL.length);
      text += page.transcript as string;
      pages += 1;
      if (page.next_offset === undefined) {
        expect(page.note).toBeUndefined();
        break;
      }
      expect(page.next_offset as number).toBeGreaterThan(offset);
      offset = page.next_offset as number;
      expect(pages).toBeLessThan(20);
    }
    expect(pages).toBeGreaterThan(2);
    expect(text).toBe(FULL);

    // The legacy name pages the same way, and a short max_chars is raised to the minimum.
    const legacy = await get(token, 'get_meeting', { id: 'm_long', max_chars: 1 });
    // A page ends at a line end, so it can be a little under the size asked for.
    expect((legacy.transcript as string).length).toBeGreaterThan(500);
    expect((legacy.transcript as string).length).toBeLessThanOrEqual(1_000);
  });

  it('respect edits on raw and summary-only reads of an already cleaned recording', async () => {
    const { token } = await mint();
    const raw = { id: 'm_long', transcript_format: 'raw' };
    expect((await get(token, 'get', raw)).transcript).toContain('raw words');
    await testEnv.DB.prepare(
      "UPDATE meetings SET transcript_override_md = 'Edited transcript', summary_override_md = 'Edited summary' WHERE id = 'm_long'",
    ).run();
    expect(await get(token, 'get', raw)).toMatchObject({ transcript: 'Edited transcript', summary: 'Edited summary' });
    expect(await get(token, 'get', { ...raw, include_transcript: false })).toMatchObject({ transcript: null, summary: 'Edited summary' });
  });

  it('leave the transcript out, and not read the segments, when asked', async () => {
    const { token } = await mint();
    const meeting = await get(token, 'get', { id: 'm_long', include_transcript: false });
    expect(meeting).toMatchObject({ id: 'm_long', title: 'Long call', transcript: null });
    expect(meeting.transcript_total_chars).toBeUndefined();
    expect(meeting.next_offset).toBeUndefined();
  });

  it('page a capture’s text, and cut its side texts', async () => {
    const { token } = await mint();
    const page = await get(token, 'get', { id: 'cap_long', max_chars: 10_000 });
    expect((page.text as string).length).toBe(10_000);
    expect(page).toMatchObject({ text_total_chars: 25_000, next_offset: 10_000, note: expect.stringContaining('offset 10000') });
    const rest2 = await get(token, 'get', { id: 'cap_long', offset: 10_000, max_chars: 20_000 });
    expect(rest2.text).toBe('n'.repeat(15_000));
    expect(rest2.next_offset).toBeUndefined();
    expect((page.ax_text as string).startsWith('a'.repeat(8_000))).toBe(true);
    expect((page.ax_text as string).length).toBeLessThan(8_100);
    expect(page.ax_text).toContain('[cut: 12000 more characters]');
    expect(page.context_md).toContain('[cut: 1000 more characters]');
  });

  it('give the REST API the whole text', async () => {
    const { token } = await mint();
    const meeting = await rest(token, '/items/m_long');
    expect(meeting.transcript).toBe(FULL);
    expect(meeting.transcript_total_chars).toBeUndefined();
    expect(meeting.next_offset).toBeUndefined();
    const capture = await rest(token, '/items/cap_long');
    expect(capture.text).toBe('n'.repeat(25_000));
    expect(capture.ax_text).toBe('a'.repeat(20_000));
    expect(capture.context_md).toBe('c'.repeat(9_000));
  });
});

describe('MCP action items and projects', () => {
  const DAY = 86_400_000;
  const T0 = Date.parse('2026-10-20T12:00:00Z');
  const rpc = async (token: string, name: string, args: Record<string, unknown>) =>
    (await (await mcpWorker.fetch(
      new Request('https://mcp.eavesy.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      mcpEnv(),
    )).json()) as { result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: unknown } };
  type Item = { index: number; text: string; meeting_id: string; meeting_date: string; project: string | null; owner?: string };
  const items = async (token: string, args: Record<string, unknown> = {}) => {
    const body = await rpc(token, 'get_action_items', args);
    expect(body.result?.isError, JSON.stringify(body)).toBeUndefined();
    const parsed = JSON.parse(body.result?.content?.[0]?.text ?? 'null') as { items: Item[]; truncated: boolean };
    expect(body.result?.structuredContent).toEqual(parsed);
    return parsed;
  };
  const texts = (result: { items: Item[] }) => result.items.map((item) => item.text);

  beforeEach(async () => {
    const list = (rows: Record<string, unknown>[]) => JSON.stringify(rows);
    await testEnv.DB.batch([
      testEnv.DB.prepare(`INSERT INTO folders (id, user_id, name, about, vocabulary_json, match_json) VALUES ('p1', 'user_mcp', 'Eavesy', '', '[]', '[]')`),
      testEnv.DB.prepare(
        `INSERT INTO meetings (id, user_id, title, started_at, source, status, folder_id, created_at, updated_at)
         VALUES ('m_new', 'user_mcp', 'Planning', ?, 'desktop', 'complete', 'p1', ?, ?),
                ('m_old', 'user_mcp', 'Retro', ?, 'desktop', 'complete', NULL, ?, ?)`,
      ).bind(T0, T0, T0, T0 - 10 * DAY, T0, T0),
      testEnv.DB.prepare(
        `INSERT INTO summaries (id, meeting_id, tldr, action_items_json, generated_by_model, generated_at)
         VALUES ('s_new', 'm_new', 'Planned.', ?, 'test', ?), ('s_old', 'm_old', 'Looked back.', ?, 'test', ?)`,
      ).bind(
        list([{ text: 'Ship the cask', owner: 'Will Rogers', completed: false }, { text: 'Email Ada', owner: 'Ada', completed: false }, { text: 'Done thing', owner: 'Will', completed: true }]),
        T0,
        list([{ text: 'Book a room', owner: 'will', completed: false }]),
        T0,
      ),
    ]);
  });

  afterEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare('DELETE FROM summaries'),
      testEnv.DB.prepare('DELETE FROM meetings'),
      testEnv.DB.prepare('DELETE FROM folders'),
    ]);
  });

  it('list the open items with their meeting’s date and project, newest meeting first, as structured content', async () => {
    const { token } = await mint();
    const all = await items(token);
    expect(all.truncated).toBe(false);
    expect(texts(all)).toEqual(['Ship the cask', 'Email Ada', 'Book a room']);
    expect(all.items[0]).toEqual({
      index: 0,
      text: 'Ship the cask',
      owner: 'Will Rogers',
      completed: false,
      meeting_id: 'm_new',
      meeting_title: 'Planning',
      meeting_date: '2026-10-20T12:00:00.000Z',
      project: 'Eavesy',
    });
    expect(all.items[2]).toMatchObject({ meeting_id: 'm_old', project: null });
    expect(texts(await items(token, { status: 'completed' }))).toEqual(['Done thing']);
    expect(texts(await items(token, { status: 'all' }))).toEqual(['Ship the cask', 'Email Ada', 'Done thing', 'Book a room']);
  });

  it('filter by owner, project, meeting and date, and cap with a limit', async () => {
    const { token } = await mint();
    // A substring of the owner, in any case.
    expect(texts(await items(token, { owner: 'WILL' }))).toEqual(['Ship the cask', 'Book a room']);
    expect(texts(await items(token, { owner: 'ada' }))).toEqual(['Email Ada']);
    expect(texts(await items(token, { project: 'eavesy' }))).toEqual(['Ship the cask', 'Email Ada']);
    expect(texts(await items(token, { meeting_id: 'm_old' }))).toEqual(['Book a room']);
    expect(texts(await items(token, { since: '2026-10-15' }))).toEqual(['Ship the cask', 'Email Ada']);
    expect(texts(await items(token, { owner: 'will', project: 'Eavesy', status: 'all' }))).toEqual(['Ship the cask', 'Done thing']);

    const limited = await items(token, { limit: 1 });
    expect(texts(limited)).toEqual(['Ship the cask']);
    expect(limited.truncated).toBe(true);
    expect((await items(token, { limit: 3 })).truncated).toBe(false);
    expect((await items(token, { limit: 100_000 })).items).toHaveLength(3);

    const refused = await rpc(token, 'get_action_items', { project: 'nope' });
    expect(refused.result?.isError).toBe(true);
    expect(refused.result?.content?.[0]?.text).toBe('No project is named "nope". The projects are "Eavesy".');
  });

  it('list projects as an object with structured content, and name the projects when one is not found', async () => {
    const { token } = await mint();
    const body = await rpc(token, 'list_projects', {});
    const parsed = JSON.parse(body.result?.content?.[0]?.text ?? 'null');
    expect(parsed).toEqual({ projects: [{ name: 'Eavesy', about: '', terms: [], people: null, recordings: 1 }] });
    expect(body.result?.structuredContent).toEqual(parsed);

    await testEnv.DB.prepare('DELETE FROM meetings').run();
    await testEnv.DB.prepare('DELETE FROM folders').run();
    const none = await rpc(token, 'get_action_items', { project: 'nope' });
    expect(none.result?.content?.[0]?.text).toBe('No project is named "nope". The user has no projects yet.');
  });

  it('keep the REST shapes: projects unchanged, action items with truncated', async () => {
    const { token } = await mint();
    const api = async (path: string) =>
      (await mcpWorker.fetch(new Request(`https://mcp.eavesy.com/v1${path}`, { headers: { authorization: `Bearer ${token}` } }), mcpEnv())).json<Record<string, unknown>>();
    expect(await api('/projects')).toEqual({ projects: [expect.objectContaining({ name: 'Eavesy' })] });
    const body = await api('/action-items?owner=ada');
    expect(body).toEqual({ action_items: [expect.objectContaining({ text: 'Email Ada', meeting_id: 'm_new' })], truncated: false });
  });
});

describe('desktop delegation', () => {
  beforeEach(async () => {
    await testEnv.DB.prepare("DELETE FROM rate_limits WHERE key GLOB 'computer-*:user_mcp:*' OR key GLOB 'browser-runs:user_mcp:*'").run();
  });

  it.each(['workspace', 'write'])('exposes only proposal, status and withdrawal for %s', async scope => {
    const { token, id } = await mint([scope]);
    const reader = await mint();
    const env = mcpEnv();
    const job = crypto.randomUUID();
    const requests: unknown[] = [];
    const idFromName = vi.fn((user: string) => user);
    env.COMPUTERS = { idFromName, get: () => ({ fetch: async (_url: string, init: {body: string}) => {
      requests.push(JSON.parse(init.body));
      return Response.json({ id: job, state: 'review', saved: false, content: 'private owner text' });
    } }) } as unknown as typeof env.COMPUTERS;
    const invoke = async (bearer: string, name: string, args: object) => {
      const response = await mcpWorker.fetch(new Request('https://mcp.eavesy.com/', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bearer },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: args } }),
      }), env);
      return (await response.json<{ result: {isError?: boolean; content: {text: string}[]} }>()).result;
    };
    const draft = { app: 'impress', content: 'Kickoff', steps: ['Agenda\nMeet the team', 'Next steps'] };
    expect((await invoke(token, 'cloud_computer_propose', { ...draft, steps: ['a'.repeat(45)] })).isError).toBe(true);
    expect((await invoke(reader.token, 'cloud_computer_propose', draft)).isError).toBe(true);
    expect(requests).toHaveLength(0);
    const proposal = await invoke(token, 'cloud_computer_propose', draft);
    expect(JSON.parse(proposal.content[0].text)).toEqual({ id: job, state: 'review', review: 'https://eavesy.com/app/browser#computer-' + job });
    expect(idFromName).toHaveBeenCalledWith('user_mcp');
    for (const op of ['status', 'withdraw']) {
      const response = await invoke(token, 'cloud_computer_' + op, { id: job });
      expect(JSON.parse(response.content[0].text)).toEqual({ id: job, state: 'review', saved: false });
    }
    expect(requests).toEqual([{ op: 'propose', connection: id, ...draft },
      { op: 'status', id: job, connection: id }, { op: 'withdraw', id: job, connection: id }]);
    for (let i = 1; i < 6; i++) expect((await invoke(token, 'cloud_computer_propose', draft)).isError).not.toBe(true);
    expect((await invoke(token, 'cloud_computer_propose', draft)).isError).toBe(true);
    const other = await mint(['write']);
    expect((await invoke(other.token, 'cloud_computer_propose', draft)).isError).not.toBe(true);
    expect(await testEnv.DB.prepare("SELECT count(*) AS n FROM rate_limits WHERE key LIKE 'computer-propose:%'").first('n')).toBe(0);
  });

  it.each(['workspace', 'write'])('normalizes %s research, rejects mixed sources and returns counts without cells', async scope => {
    const agent = await mint([scope]);
    const reader = await mint();
    const env = mcpEnv();
    const job = crypto.randomUUID();
    const calls: unknown[] = [];
    env.COMPUTERS = { idFromName: (owner: string) => owner, get: () => ({ fetch: async (_url: string, init: { body: string }) => {
      calls.push(JSON.parse(init.body));
      return Response.json({ id: job, state: 'researching', completed: 2, total: 4, rows: 2, failed: 0, saved: false, content: 'private' });
    } }) } as unknown as typeof env.COMPUTERS;
    const call = async (token: string, args: object, name = 'cloud_research_propose') => {
      const response = await mcpWorker.fetch(new Request('https://mcp.eavesy.com/', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: args } }),
      }), env);
      return (await response.json<{ result: {isError?: boolean; content: {text: string}[]} }>()).result;
    };
    const freight = { city: 'Dallas', state: 'tx' };
    expect((await call(reader.token, freight)).isError).toBe(true);
    expect((await call(agent.token, { ...freight, urls: ['https://example.org'] })).isError).toBe(true);
    expect((await call(agent.token, { urls: ['https://example.org/?private'] })).isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect(JSON.parse((await call(agent.token, freight)).content[0].text).review).toBe('https://eavesy.com/app/browser#computer-' + job);
    await call(agent.token, { urls: ['https://example.org', 'https://example.org/'] });
    expect(calls).toEqual([
      { op: 'plan', connection: agent.id, source: { city: 'DALLAS', state: 'TX', category: 'pallet' } },
      { op: 'plan', connection: agent.id, source: { urls: ['https://example.org/'] } },
    ]);
    const result = await call(agent.token, { id: job }, 'cloud_computer_status');
    expect(JSON.parse(result.content[0].text)).toEqual({ id: job, state: 'researching', completed: 2, total: 4, rows: 2, failed: 0, saved: false });
  });

  it('charges the stored research plan only and refunds both reservations for a stale approval', async () => {
    const post = (ComputerRoute.options as unknown as { server: { handlers: Record<string, RouteHandler> } }).server.handlers.POST;
    const id = crypto.randomUUID();
    const approve = () => post({ request: new Request('https://eavesy.test/api/computer', {
      method: 'POST', headers: { origin: 'https://eavesy.test', 'content-type': 'application/json' },
      body: JSON.stringify({ id, op: 'research', source: { urls: ['https://example.com/'] } }),
    }), params: {} });
    let status = 409;
    const urls = Array.from({ length: 50 }, (_, i) => 'https://example.org/' + i);
    vi.spyOn(desktopService, 'computer').mockImplementation(async (_env, _owner, command) => {
      if (command.op !== 'current') expect(command).toEqual({ op: 'research', id });
      const response = command.op === 'current'
        ? Response.json({ id, state: 'review', research: { source: { urls } } })
        : Response.json({}, { status });
      return response as unknown as Awaited<ReturnType<typeof desktopService.computer>>;
    });
    const count = (name: string) => testEnv.DB.prepare('SELECT SUM(count) AS used FROM rate_limits WHERE key GLOB ?')
      .bind(name + ':user_mcp:*').first('used');
    expect((await approve()).status).toBe(409);
    expect(await count('browser-runs')).toBe(0);
    expect(await count('computer-start')).toBe(0);
    status = 200;
    expect((await approve()).status).toBe(200);
    expect(await count('browser-runs')).toBe(7);
    expect(await count('computer-start')).toBe(1);
    expect((await approve()).status).toBe(429);
    expect(await count('computer-start')).toBe(1);
  });

  it('accepts a reviewed slide deck and charges one start for the stored edits', async () => {
    const post = (ComputerRoute.options as unknown as { server: { handlers: Record<string, RouteHandler> } }).server.handlers.POST;
    const request = (body: object) => post({ request: new Request('https://eavesy.test/api/computer', {
      method: 'POST', headers: { origin: 'https://eavesy.test', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), params: {} });
    const send = vi.spyOn(desktopService, 'computer').mockImplementation(async () =>
      Response.json({}) as unknown as Awaited<ReturnType<typeof desktopService.computer>>);
    const deck = { op: 'propose', app: 'impress', content: 'Kickoff', steps: ['Overview', 'Goals'] };
    expect((await request(deck)).status).toBe(200);
    expect(send.mock.calls[0][2]).toEqual({ ...deck, connection: null });
    const id = crypto.randomUUID();
    expect((await request({ op: 'run', id, steps: ['Changed'] })).status).toBe(200);
    expect(send.mock.calls[1][2]).toEqual({ op: 'run', id });
    for (let i = 0; i < 3; i++) expect((await request({ op: 'start', id })).status).toBe(200);
    expect((await request({ op: 'run', id })).status).toBe(429);
  });

  it('refunds stale starts, but keeps charges for accepted launches and ambiguous failures', async () => {
    const post = (ComputerRoute.options as unknown as { server: { handlers: Record<string, RouteHandler> } }).server.handlers.POST;
    const start = () => post({ request: new Request('https://eavesy.test/api/computer', {
      method: 'POST', headers: { origin: 'https://eavesy.test', 'content-type': 'application/json' },
      body: JSON.stringify({ id: crypto.randomUUID(), op: 'start' }),
    }), params: {} });
    const reply = (code: number) => Response.json({}, { status: code }) as unknown as Awaited<ReturnType<typeof desktopService.computer>>;
    const send = vi.spyOn(desktopService, 'computer').mockResolvedValueOnce(reply(409))
      .mockResolvedValueOnce(reply(400)).mockRejectedValueOnce(new Error('lost')).mockImplementation(async () => reply(200));
    expect((await start()).status).toBe(409);
    expect((await start()).status).toBe(400);
    expect((await start()).status).toBe(503);
    for (let i = 0; i < 3; i++) expect((await start()).status).toBe(200);
    expect((await start()).status).toBe(429);
    expect(send).toHaveBeenCalledTimes(6);
  });

  it('rejects cross-origin desktop actions, agent operations and arbitrary keys on the owner route', async () => {
    const post = (ComputerRoute.options as unknown as { server: { handlers: Record<string, RouteHandler> } }).server.handlers.POST;
    const request = (origin: string, action: object) => post({ request: new Request('https://eavesy.test/api/computer', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ id: crypto.randomUUID(), ...action }),
    }), params: {} });
    expect((await request('https://elsewhere.test', { op: 'start' })).status).toBe(403);
    expect((await request('https://eavesy.test', { op: 'purge' })).status).toBe(400);
    expect((await request('https://eavesy.test', { op: 'key', key: 'arbitrary' })).status).toBe(400);
    expect((await request('https://eavesy.test', { op: 'type', text: 'Hi\u202E' })).status).toBe(400);
    actor.userId = null;
    expect((await request('https://eavesy.test', { op: 'current' })).status).toBe(401);
  });
});

describe('cloud browser jobs', () => {
  const db = testEnv.DB;
  const pages = ['https://www.python.org/', 'https://example.org/docs'];
  async function invoke(token: string, name: string, args: object) {
    const response = await mcpWorker.fetch(new Request('https://mcp.eavesy.com/', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: args } }),
    }), mcpEnv());
    const { result } = await response.json<{result: {isError?: boolean; content: {text: string}[]}}>();
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }

  it('refuses cross-origin approval and uses the authenticated account only', async () => {
    const { token } = await mint(['write']);
    const { id } = await invoke(token, 'cloud_browser_propose', { urls: pages });
    const post = (BrowserJobsRoute.options as unknown as { server: { handlers: Record<string, RouteHandler> } }).server.handlers.POST;
    const request = (origin: string) => post({ request: new Request('https://eavesy.test/api/browser-jobs', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'approve', id }),
    }), params: {} });
    expect((await request('https://elsewhere.test')).status).toBe(403);
    actor.userId = 'other';
    expect((await request('https://eavesy.test')).status).toBe(400);
    expect((await listBrowserJobs(db, 'user_mcp', id))[0].state).toBe('review');
  });

  it('lets read clients discover freight companies and surfaces registry outages', async () => {
    const { token } = await mint();
    const search = () => invoke(token, 'find_freight_companies', { city: 'Dallas', state: 'TX' });
    const remote = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json([{
      legal_name: 'Example', dot_number: '321', crgo_beverages: 'X', power_units: '4', classdef: 'PRIVATE PROPERTY',
    }])).mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect(await search()).toMatchObject({ city: 'DALLAS', prospects: [{ dot: '321', name: 'Example' }] });
    expect(String(remote.mock.calls[0][0])).toContain('https://data.transportation.gov/resource/az4n-8mr2.json');
    await expect(search()).rejects.toThrow('limiting requests');
  });

  it('accepts only bounded public page lists', () => {
    expect(publicPages([...pages, ...pages])).toEqual(pages);
    for (const bad of ['file:///docs', 'https://localhost', 'http://example.org', 'https://127.0.0.1/',
      'https://foo.local/', 'https://user@example.com/', 'https://example.org/?secret=x', 'https://example.org/#foo',
      'https://2130706433/', 'https://[::1]/', 'https://example.org:8080/', 'https://example.org/\n']) {
      expect(() => publicPages([bad])).toThrow();
    }
    expect(() => publicPages(Array(51).fill(pages[0]))).toThrow();
  });

  it('processes 50 sources over seven deliveries and pages the results', async () => {
    await db.prepare("DELETE FROM rate_limits WHERE key LIKE 'browser-runs:user_mcp:%'").run();
    const { token } = await mint(['write']);
    const urls = Array.from({ length: 50 }, (_, i) => 'https://example.org/company/' + i);
    const { id } = await invoke(token, 'cloud_browser_propose', { urls });
    const enqueue = vi.fn(async () => {});
    await decideBrowserJob(db, 'user_mcp', id, 'approve', enqueue);
    const second = await invoke(token, 'cloud_browser_propose', { urls });
    await expect(decideBrowserJob(db, 'user_mcp', second.id, 'approve', enqueue)).rejects.toThrow('Daily limit');
    const render = vi.fn(async () => Response.json({ success: true, result: 'page' }));
    const run = () => runBrowserJob(db, { quickAction: render } as unknown as BrowserRun, id, enqueue);
    enqueue.mockRejectedValueOnce(new Error('offline'));
    await expect(run()).rejects.toThrow('offline');
    for (let i = 0; i < 6; i++) await run();
    expect(render).toHaveBeenCalledTimes(50);
    expect(enqueue).toHaveBeenCalledTimes(7);
    const sources: string[] = [];
    for (let offset = 0; offset < 50; offset += 8) {
      const response = await invoke(token, 'cloud_browser_status', { id, offset });
      expect(response.state).toBe('complete');
      expect(response.nextOffset).toBe(offset === 48 ? undefined : offset + 8);
      for (const page of response.untrustedPages) sources.push(page.url);
    }
    expect(sources).toEqual(urls);
    await db.prepare("DELETE FROM rate_limits WHERE key LIKE 'browser-runs:user_mcp:%'").run();
  });

  async function reviewTab() {
    // Isolate the new tab fixtures without changing unrelated limits.
    for (const name of ['browser-proposals', 'browser-runs', 'browser-resumes', 'live-attempts', 'live-page']) {
      await db.prepare('DELETE FROM rate_limits WHERE key GLOB ?').bind(name + ':user_mcp:*').run();
    }
    const { token } = await mint(['write']);
    const { id } = await invoke(token, 'cloud_browser_propose', { urls: pages });
    const input = { id, index: 0, url: pages[0] };
    const owner = 'user_mcp';
    const decide = (action: 'approve' | 'pause' | 'resume' | 'stop') =>
      decideBrowserJob(db, owner, id, action, async () => {});
    await decide('approve');
    await decide('pause');
    const close = vi.fn(async () => {});
    const goto = vi.fn(async () => {});
    const schedule = vi.fn(async (_time: number) => {});
    let count = 0;
    const send = vi.fn(async (method: string) => method === 'Cloudflare.getLiveView'
      ? { devtoolsFrontendUrl: 'https://live.browser.run/ui/view/' + (++count) } : { active: true });
    const launch = vi.fn(async () => ({ close, newPage: async () => ({ goto, createCDPSession: async () => ({ send }) }) }));
    const tabs = new TabController({ DB: db, BROWSER: {} as never }, schedule, launch as never);
    return { owner, token, input, decide, close, goto, schedule, send, launch, tabs };
  }

  it('reopens the same tab with a fresh link but no new launch or extended lifetime', async () => {
    const { tabs, input, owner, token, launch, close, goto, schedule } = await reviewTab();
    await expect(tabs.request('other', input, 'open')).rejects.toThrow();
    await expect(tabs.request(owner, { ...input, url: pages[1] }, 'open')).rejects.toThrow();
    expect(launch).not.toHaveBeenCalled();
    const opened = await tabs.request(owner, input, 'open');
    expect(opened).toMatchObject({ link: 'https://live.browser.run/ui/view/1' });
    await tabs.check();
    expect(schedule).toHaveBeenCalledTimes(2);
    await expect(tabs.request('other', input, 'return')).rejects.toThrow();
    await expect(tabs.request('other', input, 'close')).rejects.toThrow();
    expect(await tabs.request(owner, input, 'status')).toEqual({ until: opened.until, starting: false });
    expect(await tabs.request(owner, input, 'return')).toEqual({ until: opened.until, link: 'https://live.browser.run/ui/view/2' });
    expect(await invoke(token, 'cloud_browser_status', { id: input.id })).toEqual({
      id: input.id, total: 2, completed: 0, state: 'paused',
    });
    await tabs.request(owner, input, 'close');
    await expect(tabs.request(owner, input, 'return')).rejects.toThrow('ended');
    expect(launch).toHaveBeenCalledOnce();
    expect(goto).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes an old review even if the job immediately pauses on the same page again', async () => {
    const { tabs, input, owner, decide, close } = await reviewTab();
    await tabs.request(owner, input, 'open');
    await decide('resume');
    await decide('pause');
    await tabs.check();
    expect(close).toHaveBeenCalledOnce();
    await expect(tabs.request(owner, input, 'return')).rejects.toThrow('ended');
  });

  it('closes the browser if stopped during navigation and never returns a link', async () => {
    const { tabs, input, owner, decide, close, goto } = await reviewTab();
    goto.mockImplementationOnce(async () => { await decide('stop'); });
    await expect(tabs.request(owner, input, 'open')).rejects.toThrow();
    expect(close).toHaveBeenCalledOnce();
  });

  it('ends a live tab on Done even if the owner leaves Eavesy', async () => {
    const { tabs, input, owner, close, send } = await reviewTab();
    await tabs.request(owner, input, 'open');
    send.mockResolvedValueOnce({ active: false });
    await tabs.check();
    await tabs.check();
    expect(close).toHaveBeenCalledOnce();
    expect((await tabs.request(owner, input, 'status')).until).toBe(0);
  });

  it('recovers the original handoff without storing viewer links, extending time or resetting views', async () => {
    const { owner, input, schedule } = await reviewTab();
    const environment = { DB: db, BROWSER: {} as never };
    const send = vi.fn(async (method: string) => method === 'Cloudflare.getLiveView'
      ? { devtoolsFrontendUrl: 'https://live.browser.run/ui/view' }
      : { active: true, handoffId: 'original' });
    const page = { goto: async () => {}, createCDPSession: async () => ({ send }) };
    const browser = { sessionId: () => 'synthetic-browser', close: vi.fn(async () => {}),
      pages: async () => [page], newPage: async () => page };
    const launch = vi.fn(async () => browser);
    const connect = vi.fn(async () => browser);
    type Saved = Parameters<TabController['restore']>[0];
    let record: Saved | undefined;
    const make = () => new TabController(environment, schedule, launch as never, async state => {
      record = state;
    }, connect as never);
    const opened = await make().request(owner, input, 'open');
    expect(record).toMatchObject({ views: 1, until: opened.until, handoffId: 'original' });
    expect(JSON.stringify(record)).not.toContain('live.browser.run');
    const recovered = make();
    await recovered.restore({ ...record!, views: 29 });
    expect(await recovered.request(owner, input, 'return')).toEqual(opened);
    await expect(recovered.request(owner, input, 'return')).rejects.toThrow('limit');
    expect(connect).toHaveBeenCalledOnce();
    expect(launch).toHaveBeenCalledOnce();
    expect(record?.views).toBe(30);
    await recovered.request(owner, input, 'close');
    expect(record).toBeUndefined();
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it('retries a transient handoff lookup on the same browser without changing the deadline', async () => {
    const { owner, input, schedule, launch } = await reviewTab();
    const page = await pausedPage(db, owner, input);
    const send = vi.fn(async () => ({ active: true, handoffId: 'review' }))
      .mockRejectedValueOnce(new Error('temporary failure'));
    const detach = vi.fn(async () => {});
    const browser = { close: vi.fn(), sessionId: () => 'original',
      pages: async () => [{ createCDPSession: async () => ({ send, detach }) }] };
    const connect = vi.fn(async () => browser);
    const clear = vi.fn(async () => {});
    const tabs = new TabController({ DB: db, BROWSER: {} as never }, schedule, launch as never, clear, connect as never);
    const until = Date.now() + 60000;
    await tabs.restore({ owner, input, pauseId: page!.pauseId, until, views: 2, browserId: 'original', handoffId: 'review' });
    expect(await tabs.request(owner, input, 'status')).toEqual({ until, starting: false });
    expect(send).toHaveBeenCalledTimes(2);
    expect(detach).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
    expect(launch).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    await tabs.request(owner, input, 'close');
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it('discards a control if the review ends during lookup and never retries a closed job', async () => {
    const { owner, input, schedule, launch, decide } = await reviewTab();
    const page = await pausedPage(db, owner, input);
    const detach = vi.fn(async () => {});
    const send = async () => {
      await decide('stop');
      return { active: true, handoffId: 'review' };
    };
    const browser = { close: vi.fn(async () => {}),
      pages: vi.fn(async () => [{ createCDPSession: async () => ({ send, detach }) }]) };
    const connect = vi.fn(async () => browser);
    const tabs = new TabController({ DB: db, BROWSER: {} as never }, schedule, launch as never, undefined, connect as never);
    await tabs.restore({ owner, input, pauseId: page!.pauseId, until: Date.now() + 60000, views: 2, browserId: 'original', handoffId: 'review' });
    expect(detach).toHaveBeenCalledOnce();
    expect(browser.pages).toHaveBeenCalledOnce();
    expect(browser.close).toHaveBeenCalledOnce();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('does not replace a missing browser with a new start during recovery', async () => {
    const { owner, input, schedule, launch } = await reviewTab();
    const clear = vi.fn(async () => {});
    const tabs = new TabController({ DB: db, BROWSER: {} as never }, schedule, launch as never, clear,
      async () => { throw new Error('gone'); });
    await tabs.restore({ owner, input, pauseId: 0, until: Date.now() + 10000, views: 1, browserId: 'gone', handoffId: 'gone' });
    expect(clear).toHaveBeenCalledWith();
    expect(launch).not.toHaveBeenCalled();
    expect((await tabs.request(owner, input, 'status')).until).toBe(0);
  });

  it('allows only one launch, retries a transient check and closes at the original deadline', async () => {
    const { tabs, owner, input, schedule, launch, close, send } = await reviewTab();
    const before = Date.now();
    const calls = await Promise.allSettled([tabs.request(owner, input, 'open'), tabs.request(owner, input, 'open')]);
    expect(calls.some(call => call.status === 'fulfilled')).toBe(true);
    expect(launch).toHaveBeenCalledOnce();
    expect(schedule.mock.calls[0][0]).toBeGreaterThanOrEqual(before + 8000);
    expect(schedule.mock.calls[0][0]).toBeLessThanOrEqual(Date.now() + 8000);
    send.mockRejectedValueOnce(new Error('temporary'));
    await tabs.check();
    expect(close).not.toHaveBeenCalled();
    await tabs.check();
    expect(close).not.toHaveBeenCalled();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(before + 700000);
    try { await tabs.check(); } finally { clock.mockRestore(); }
    expect(close).toHaveBeenCalledOnce();
  });

  it('refunds live tabs that fail before delivery', async () => {
    const { token } = await mint(['write']);
    const { id } = await invoke(token, 'cloud_browser_propose', { urls: pages });
    await decideBrowserJob(db, 'user_mcp', id, 'approve', async () => {});
    await decideBrowserJob(db, 'user_mcp', id, 'pause', async () => {});
    const used = () => db.prepare("SELECT COALESCE(SUM(count),0) AS uses FROM rate_limits WHERE key LIKE 'live-page:user_mcp:%'").first();
    const before = await used();
    const response = await openLivePage(db, 'user_mcp', { id, index: 0, url: pages[0] }, {} as never,
      async () => { throw new Error('unavailable'); });
    expect(await response.text()).toContain('unavailable');
    expect(await used()).toEqual(before);
  });

  it('limits live review to the owner and records only explicit notes once', async () => {
    const { token } = await mint(['write']);
    const { id } = await invoke(token, 'cloud_browser_propose', { urls: pages });
    const input = { id, index: 0, url: pages[0] };
    const enqueue = async () => {};
    const close = vi.fn(async () => {});
    const goto = vi.fn(async () => {});
    const send = vi.fn(async () => ({ devtoolsFrontendUrl: 'https://live.browser.run/ui/view' }));
    const start = vi.fn(async () => ({
      newPage: async () => ({ goto, createCDPSession: async () => ({ send }) }), close,
    }));
    const live = (user: string) => openLivePage(db, user, input, {} as never, start as never);
    await expect(live('user_mcp')).rejects.toThrow('paused');
    await decideBrowserJob(db, 'user_mcp', id, 'approve', enqueue);
    await decideBrowserJob(db, 'user_mcp', id, 'pause', enqueue);
    await expect(live('other')).rejects.toThrow('paused');
    await expect(saveNote(db, 'other', input, 'private')).rejects.toThrow();
    await expect(saveNote(db, 'user_mcp', { ...input, url: pages[1] }, 'wrong')).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
    const response = await live('user_mcp');
    expect(response.headers.get('cache-control')).toContain('no-store');
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('https://live.browser.run/ui/view');
    expect(start).toHaveBeenCalledWith('www.python.org', {});
    expect(goto).toHaveBeenCalledWith(pages[0], expect.anything());
    await reader.cancel();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce(), { timeout: 4800 });
    const write = () => saveNote(db, 'user_mcp', input, 'Reviewed');
    await write();
    await expect(write()).rejects.toThrow();
    expect(await invoke(token, 'cloud_browser_status', { id })).toEqual({ id, total: 2, completed: 1, state: 'paused' });
    await saveNote(db, 'user_mcp', { id, index: 1, url: pages[1] }, 'Second');
    expect(await invoke(token, 'cloud_browser_status', { id })).toEqual({
      id, total: 2, completed: 2, state: 'complete',
      untrustedPages: [{ url: pages[0], text: 'Reviewed', manual: true }, { url: pages[1], text: 'Second', manual: true }],
    });
  }, 10000);

  it.each(['workspace', 'write'])('requires owner review, isolates connections, saves progress and ignores redelivery for %s', async scope => {
    const { token } = await mint([scope]);
    const second = await mint(['write']);
    const readonly = await mint();
    await expect(invoke(readonly.token, 'cloud_browser_propose', { urls: pages })).rejects.toThrow('write access');
    const job = await invoke(token, 'cloud_browser_propose', { urls: pages });
    expect(job.state).toBe('review');
    expect(job.review).toContain(job.id);
    const status = () => invoke(token, 'cloud_browser_status', { id: job.id });
    await expect(invoke(second.token, 'cloud_browser_status', { id: job.id })).rejects.toThrow('Unknown');
    const enqueue = vi.fn(async () => {});
    await expect(decideBrowserJob(db, 'someone_else', job.id, 'approve', enqueue)).rejects.toThrow();
    const render = vi.fn(async (_: string, options: {url: string}) => {
      await expect(runBrowserJob(db, browser, job.id)).rejects.toThrow('already running');
      if (options.url === pages[1]) return new Response(null, { status: 503 });
      return Response.json({ success: true, result: 'x'.repeat(5000) });
    });
    const browser = { quickAction: render } as unknown as BrowserRun;
    await runBrowserJob(db, browser, job.id);
    expect(render).not.toHaveBeenCalled();
    await decideBrowserJob(db, 'user_mcp', job.id, 'approve', enqueue);
    await expect(decideBrowserJob(db, 'user_mcp', job.id, 'approve', enqueue)).rejects.toThrow();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(job.id);
    await runBrowserJob(db, browser, job.id);
    await runBrowserJob(db, browser, job.id);
    expect(render).toHaveBeenCalledTimes(2);
    expect(render.mock.calls[0][1]).toMatchObject({ allowResourceTypes: ['document'], setJavaScriptEnabled: false });
    const result = await status();
    expect(result).toMatchObject({ state: 'partial', completed: 2 });
    expect((await listBrowserJobs(db, 'user_mcp'))[0]).toMatchObject({ results: [], completed: 2 });
    expect(result.untrustedPages[0].text).toHaveLength(4000);
    expect(result.untrustedPages[1].failed).toBe(true);
    await decideBrowserJob(db, 'user_mcp', job.id, 'delete', enqueue);
    await expect(status()).rejects.toThrow('Unknown');
  });

  it('resumes at the first unsaved page and keeps paused excerpts private', async () => {
    const { token } = await mint(['write']);
    const { id } = await invoke(token, 'cloud_browser_propose', { urls: pages });
    const enqueue = vi.fn(async () => {});
    const decide = (action: 'approve' | 'pause' | 'resume') => decideBrowserJob(db, 'user_mcp', id, action, enqueue);
    await expect(decide('resume')).rejects.toThrow();
    await decide('approve');
    await expect(decideBrowserJob(db, 'other', id, 'pause', enqueue)).rejects.toThrow();
    const render = vi.fn(async (_: string, options: { url: string }) => {
      if (render.mock.calls.length === 2) await decide('pause');
      return Response.json({ success: true, result: options.url });
    });
    const run = () => runBrowserJob(db, { quickAction: render } as unknown as BrowserRun, id);
    await run();
    await run();
    expect(await invoke(token, 'cloud_browser_status', { id })).toEqual({ id, total: 2, completed: 1, state: 'paused' });
    enqueue.mockRejectedValueOnce(new Error('offline'));
    await expect(decide('resume')).rejects.toThrow('Could not resume');
    await decide('resume');
    await run();
    expect(render.mock.calls.map((call) => call[1].url)).toEqual([...pages, pages[1]]);
    expect(await invoke(token, 'cloud_browser_status', { id })).toMatchObject({ state: 'complete', completed: 2 });
  });

  it('counts successful resumes and rejects pauses outside the active window', async () => {
    await db.prepare("DELETE FROM rate_limits WHERE key LIKE 'browser-resumes:user_mcp:%'").run();
    const { token } = await mint(['write']);
    const { id } = await invoke(token, 'cloud_browser_propose', { urls: pages });
    const enqueue = vi.fn(async () => {});
    const decide = (action: 'approve' | 'pause' | 'resume') => decideBrowserJob(db, 'user_mcp', id, action, enqueue);
    await expect(decide('pause')).rejects.toThrow('already changed');
    await decide('approve');
    await decide('pause');
    for (let i = 0; i < 3; i++) {
      enqueue.mockRejectedValueOnce(new Error('offline'));
      await expect(decide('resume')).rejects.toThrow('Could not resume');
    }
    for (let i = 0; i < 12; i++) {
      await decide('resume');
      await decide('pause');
    }
    await expect(decide('resume')).rejects.toThrow('Too many resumes');
    await db.prepare("UPDATE browser_jobs SET expires_at=0,state='queued' WHERE id=?").bind(id).run();
    await expect(decide('pause')).rejects.toThrow('already changed');
  });

  it('only the requesting connection can withdraw a pending job', async () => {
    const first = await mint(['write']);
    const second = await mint(['write']);
    const { id } = await invoke(first.token, 'cloud_browser_propose', { urls: pages });
    await expect(invoke(second.token, 'cloud_browser_stop', { id })).rejects.toThrow('Unknown');
    expect(await invoke(first.token, 'cloud_browser_status', { id })).toEqual({ id, total: 2, completed: 0, state: 'review' });
    expect(await invoke(first.token, 'cloud_browser_stop', { id })).toMatchObject({ state: 'stopped' });
  });

  it('never publishes a late page after stop and ignores revoked connections', async () => {
    const { token, id } = await mint(['write']);
    const enqueue = async () => {};
    for (const stop of [true, false]) {
      const job = await invoke(token, 'cloud_browser_propose', { urls: pages });
      await decideBrowserJob(db, 'user_mcp', job.id, 'approve', enqueue);
      const render = vi.fn(async () => {
        await decideBrowserJob(db, 'user_mcp', job.id, 'stop', enqueue);
        return Response.json({ success: true, result: 'late' });
      });
      if (!stop) await db.prepare('UPDATE mcp_tokens SET revoked_at=? WHERE id=?').bind(Date.now(), id).run();
      await runBrowserJob(db, { quickAction: render } as unknown as BrowserRun, job.id);
      expect(render).toHaveBeenCalledTimes(stop ? 1 : 0);
      const jobs = await listBrowserJobs(db, 'user_mcp', job.id);
      if (stop) expect(jobs[0]).toMatchObject({ state: 'stopped', results: [] });
      else {
        expect(jobs[0].state).toBe('stopped');
        expect(await listBrowserJobs(db, 'user_mcp', job.id, id)).toEqual([]);
      }
    }
  });
});
