import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { worker as mcpWorker } from '../../../workers/mcp/src/index';
import { Route as AuthorizeRoute } from '../../src/routes/api/oauth/authorize';
import { Route as McpTokensRoute } from '../../src/routes/api/mcp-tokens';
import { DOCUMENT_CLIENT_CONNECTIONS_MAX, forgetFailedClientDocuments, pkceChallenge, sha256Hex } from '../../src/server/mcp-oauth';

interface TestEnv {
  DB: D1Database;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
}

const testEnv = env as unknown as TestEnv;
type RouteHandler = (ctx: { request: Request; params: Record<string, string> }) => Promise<Response>;
const handler = (route: unknown, method: string) =>
  (route as { options: { server: { handlers: Record<string, RouteHandler> } } }).options.server.handlers[method];

const actor = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../src/server/auth', () => ({
  resolveActor: async () => {
    if (!actor.userId) throw new Error('not_authenticated');
    return { userId: actor.userId, isAnonymous: false };
  },
  tryResolveActor: async () => (actor.userId ? { userId: actor.userId, isAnonymous: false } : null),
}));

const MCP = 'https://mcp.eavesy.com';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'a'.repeat(20) + '-._~' + 'b'.repeat(30);
const mcpEnv = () => ({ DB: testEnv.DB, AI: {}, VECTORIZE: {} }) as unknown as Parameters<typeof mcpWorker.fetch>[1];
const mcp = (path: string, init?: RequestInit) => mcpWorker.fetch(new Request(`${MCP}${path}`, init), mcpEnv());

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  actor.userId = 'user_oauth';
  await testEnv.DB.batch([
    testEnv.DB.prepare('DELETE FROM mcp_tokens'),
    testEnv.DB.prepare('DELETE FROM oauth_codes'),
    testEnv.DB.prepare('DELETE FROM oauth_clients'),
    testEnv.DB.prepare('DELETE FROM rate_limits'),
    testEnv.DB.prepare('DELETE FROM users'),
  ]);
  const now = Date.now();
  await testEnv.DB.prepare(
    `INSERT INTO users (id, default_transcription_engine, default_language, is_anonymous, created_at, updated_at)
     VALUES ('user_oauth', 'whisper', 'en', 0, ?, ?)`,
  )
    .bind(now, now)
    .run();
});

async function register(body: Record<string, unknown> = { client_name: 'Claude', redirect_uris: [REDIRECT] }) {
  return await mcp('/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
    body: JSON.stringify(body),
  });
}

async function clientId(): Promise<string> {
  const response = await register();
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

async function authorizeQuery(client: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    client_id: client,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: await pkceChallenge(VERIFIER),
    code_challenge_method: 'S256',
    state: 'xyz',
    ...extra,
  });
}

async function consent(query: URLSearchParams, decision: 'approve' | 'deny' = 'approve', scopes = ['read'], agentMode?: string) {
  return await handler(AuthorizeRoute, 'POST')({
    request: new Request('https://eavesy.com/api/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://eavesy.com' },
      body: JSON.stringify({ params: Object.fromEntries(query), decision, scopes, agentMode }),
    }),
    params: {},
  });
}

async function code(client: string, extra: Record<string, string> = {}, scopes = ['read'], agentMode?: string): Promise<string> {
  const response = await consent(await authorizeQuery(client, extra), 'approve', scopes, agentMode);
  const { redirectTo } = (await response.json()) as { redirectTo: string };
  const url = new URL(redirectTo);
  expect(url.origin + url.pathname).toBe(REDIRECT);
  expect(url.searchParams.get('state')).toBe('xyz');
  expect(url.searchParams.get('iss')).toBe(MCP);
  return url.searchParams.get('code')!;
}

const token = (form: Record<string, string>) =>
  mcp('/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  token_type: string;
}

async function tokens(client: string, scopes = ['read'], extra: Record<string, string> = {}): Promise<Tokens> {
  const response = await token({
    grant_type: 'authorization_code',
    code: await code(client, extra, scopes),
    code_verifier: VERIFIER,
    client_id: client,
    redirect_uri: REDIRECT,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return await response.json();
}

const toolsList = (accessToken: string) =>
  mcp('/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

describe('MCP OAuth discovery', () => {
  it('answers an unauthenticated MCP request with a 401 that points at the resource metadata', async () => {
    const response = await mcp('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${MCP}/.well-known/oauth-protected-resource"`,
    );
    // A person opening the URL in a browser still gets a page, not an error.
    expect((await mcp('/')).status).toBe(200);
  });

  it('flags a bad token as invalid_token so clients start over', async () => {
    const response = await toolsList('nt_wrong');
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('publishes protected-resource and authorization-server metadata', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const response = await mcp(path);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(await response.json()).toMatchObject({ resource: MCP, authorization_servers: [MCP] });
    }
    const metadata = await (await mcp('/.well-known/oauth-authorization-server')).json();
    expect(metadata).toMatchObject({
      issuer: MCP,
      authorization_endpoint: `${MCP}/authorize`,
      token_endpoint: `${MCP}/token`,
      registration_endpoint: `${MCP}/register`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['read', 'write', 'workspace', 'mac'],
    });
    expect((await mcp('/token', { method: 'OPTIONS' })).status).toBe(204);
  });
});

describe('MCP OAuth client registration', () => {
  it('registers public clients with https, loopback or app-scheme redirects', async () => {
    const response = await register({
      client_name: 'Claude Code',
      redirect_uris: ['http://localhost:33418/callback', 'http://127.0.0.1/cb', 'cursor://anysphere.cursor/oauth'],
      token_endpoint_auth_method: 'client_secret_post',
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      client_id: expect.stringMatching(/^mcpc_/),
      client_name: 'Claude Code',
      token_endpoint_auth_method: 'none',
    });
  });

  it('refuses redirects an attacker could use', async () => {
    for (const uri of ['http://evil.example/cb', 'javascript:alert(1)', 'https://claude.ai/cb#frag', 'data:text/html,hi', 'not a url']) {
      const response = await register({ client_name: 'x', redirect_uris: [uri] });
      expect(response.status, uri).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
    }
    expect((await register({ client_name: 'x' })).status).toBe(400);
  });

  it('rate-limits registrations per IP', async () => {
    expect((await register()).status).toBe(201);
    // One short of the hourly limit, without registering hundreds of clients to get there.
    const filled = await testEnv.DB.prepare("UPDATE rate_limits SET count = 299 WHERE key LIKE 'mcp-register:%'").run();
    expect(filled.meta.changes).toBe(1);
    expect((await register()).status).toBe(201);
    expect((await register()).status).toBe(429);
  });
});

describe('MCP OAuth authorization', () => {
  it('sends a valid request to the consent screen on the web app', async () => {
    const client = await clientId();
    const response = await mcp(`/authorize?${await authorizeQuery(client)}`, { redirect: 'manual' });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(location.origin + location.pathname).toBe('https://eavesy.com/connect/mcp');
    expect(location.searchParams.get('client_id')).toBe(client);
  });

  it('never redirects to a URI it can’t trust', async () => {
    const client = await clientId();
    const unknownClient = await mcp(`/authorize?${await authorizeQuery('mcpc_nope')}`);
    expect(unknownClient.status).toBe(400);
    expect(unknownClient.headers.get('location')).toBeNull();
    const badRedirect = await mcp(`/authorize?${await authorizeQuery(client, { redirect_uri: 'https://evil.example/cb' })}`);
    expect(badRedirect.status).toBe(400);
    expect(badRedirect.headers.get('location')).toBeNull();
  });

  it('returns errors to a trusted redirect URI', async () => {
    const client = await clientId();
    const noPkce = await mcp(`/authorize?${await authorizeQuery(client, { code_challenge_method: 'plain' })}`);
    expect(noPkce.status).toBe(302);
    const location = new URL(noPkce.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('state')).toBe('xyz');

    const otherResource = await mcp(`/authorize?${await authorizeQuery(client, { resource: 'https://other.example/' })}`);
    expect(new URL(otherResource.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
    const badScope = await mcp(`/authorize?${await authorizeQuery(client, { scope: 'read admin' })}`);
    expect(new URL(badScope.headers.get('location')!).searchParams.get('error')).toBe('invalid_scope');
  });

  it('tells the consent screen who is asking, for signed-in users only', async () => {
    const client = await clientId();
    const describe = (query: URLSearchParams) =>
      handler(AuthorizeRoute, 'GET')({ request: new Request(`https://eavesy.com/api/oauth/authorize?${query}`), params: {} });
    const query = await authorizeQuery(client, { scope: 'read write' });
    expect(await (await describe(query)).json()).toEqual({
      clientName: 'Claude',
      returnsTo: { kind: 'web', label: 'claude.ai' },
      scopes: ['read', 'write'],
    });
    actor.userId = null;
    expect((await describe(query)).status).toBe(401);
  });

  it('only accepts the user’s answer as JSON from its own origin', async () => {
    const client = await clientId();
    const query = await authorizeQuery(client);
    const post = (headers: Record<string, string>) =>
      handler(AuthorizeRoute, 'POST')({
        request: new Request('https://eavesy.com/api/oauth/authorize', {
          method: 'POST',
          headers,
          body: JSON.stringify({ params: Object.fromEntries(query), decision: 'approve' }),
        }),
        params: {},
      });
    expect((await post({ 'content-type': 'text/plain' })).status).toBe(403);
    expect((await post({ 'content-type': 'application/json', origin: 'https://evil.example' })).status).toBe(403);
    actor.userId = null;
    expect((await post({ 'content-type': 'application/json' })).status).toBe(401);
  });

  it('sends access_denied back when the user cancels', async () => {
    const client = await clientId();
    const { redirectTo } = (await (await consent(await authorizeQuery(client), 'deny')).json()) as { redirectTo: string };
    const url = new URL(redirectTo);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('code')).toBeNull();
  });
});

describe('MCP OAuth client metadata documents', () => {
  const CLIENT = 'https://claude.ai/oauth/mcp-client.json';
  const doc = (over: Record<string, unknown> = {}) => ({ client_id: CLIENT, client_name: 'Claude', redirect_uris: [REDIRECT], ...over });
  const serve = (body: unknown, status = 200) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      // Build the request for real: the runtime throws here on an option it doesn't take.
      new Request(input as string, init);
      return new Response(JSON.stringify(body), { status });
    });
  afterEach(() => {
    vi.restoreAllMocks();
    forgetFailedClientDocuments();
  });

  it('says so in the server metadata', async () => {
    const metadata = (await (await mcp('/.well-known/oauth-authorization-server')).json()) as Record<string, unknown>;
    expect(metadata.client_id_metadata_document_supported).toBe(true);
  });

  it('takes a client that publishes its own document, with no registration', async () => {
    const fetched = serve(doc());
    const query = await authorizeQuery(CLIENT);
    const response = await mcp(`/authorize?${query}`, { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('location')!).pathname).toBe('/connect/mcp');
    const described = await handler(AuthorizeRoute, 'GET')({ request: new Request(`https://eavesy.com/api/oauth/authorize?${query}`), params: {} });
    expect(await described.json()).toMatchObject({ clientName: 'Claude', clientHost: 'claude.ai' });
    // Kept for a day: the second look did not fetch again.
    expect(fetched).toHaveBeenCalledTimes(1);
    expect((await toolsList((await tokens(CLIENT)).access_token)).status).toBe(200);
  });

  it('keeps every computer connected: the app has one id on all of them', async () => {
    serve(doc());
    const first = await tokens(CLIENT);
    const second = await tokens(CLIENT);
    expect((await toolsList(first.access_token)).status).toBe(200);
    expect((await toolsList(second.access_token)).status).toBe(200);
    expect((await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: CLIENT })).status).toBe(200);
    // Signing in again and again doesn't pile up: past the limit, the one used longest ago ends.
    await testEnv.DB.prepare('UPDATE mcp_tokens SET last_used_at = 1 WHERE refresh_hash IS NOT NULL AND client_id = ? AND created_at = (SELECT MIN(created_at) FROM mcp_tokens WHERE client_id = ? AND revoked_at IS NULL)').bind(CLIENT, CLIENT).run();
    const count = async () => (await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE client_id = ? AND user_id = ? AND revoked_at IS NULL').bind(CLIENT, actor.userId).first<{ n: number }>())?.n;
    let latest = second;
    for (let i = await count() ?? 0; i <= DOCUMENT_CLIENT_CONNECTIONS_MAX; i++) latest = await tokens(CLIENT);
    expect(await count()).toBe(DOCUMENT_CLIENT_CONNECTIONS_MAX);
    expect((await toolsList(latest.access_token)).status).toBe(200);
    expect((await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: CLIENT })).status).toBe(400);
    // One whose sign-in ran out is replaced.
    await testEnv.DB.prepare('UPDATE mcp_tokens SET refresh_expires_at = ? WHERE client_id = ?').bind(Date.now() - 1, CLIENT).run();
    const third = await tokens(CLIENT);
    const live = await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE client_id = ? AND user_id = ? AND revoked_at IS NULL').bind(CLIENT, actor.userId).first<{ n: number }>();
    expect(live?.n).toBe(1);
    expect((await toolsList(third.access_token)).status).toBe(200);
  });

  it('refuses a document that names another client, wants a secret, or lists a redirect it may not use', async () => {
    for (const bad of [
      doc({ client_id: 'https://claude.ai/other.json' }),
      doc({ token_endpoint_auth_method: 'client_secret_post' }),
      doc({ redirect_uris: ['http://evil.example/cb'] }),
      doc({ redirect_uris: [] }),
    ]) {
      serve(bad);
      expect((await mcp(`/authorize?${await authorizeQuery(CLIENT)}`)).status).toBe(400);
      vi.restoreAllMocks();
      forgetFailedClientDocuments();
    }
    serve({ ...doc(), padding: 'x'.repeat(20_000) });
    expect((await mcp(`/authorize?${await authorizeQuery(CLIENT)}`)).status).toBe(400);
    vi.restoreAllMocks();
    forgetFailedClientDocuments();
    const missing = serve(doc(), 404);
    expect((await mcp(`/authorize?${await authorizeQuery(CLIENT)}`)).status).toBe(400);
    // A document that just failed is not fetched again straight away.
    expect((await mcp(`/authorize?${await authorizeQuery(CLIENT)}`)).status).toBe(400);
    expect(missing).toHaveBeenCalledTimes(1);
    const stored = await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM oauth_clients WHERE id = ?').bind(CLIENT).first<{ n: number }>();
    expect(stored?.n).toBe(0);
  });

  it('never fetches an address that is not a public https page with a path', async () => {
    const fetched = serve(doc());
    for (const id of ['https://claude.ai', 'https://localhost/client.json', 'https://10.0.0.1/client.json', 'https://[::1]/client.json', 'http://claude.ai/client.json', 'https://claude.ai/a/../client.json', 'https://printer.local/client.json', 'https://db.internal/client.json']) {
      expect((await mcp(`/authorize?${await authorizeQuery(id)}`)).status).toBe(400);
    }
    expect(fetched).not.toHaveBeenCalled();
  });

  it('keeps using the copy it has when the document can’t be fetched again', async () => {
    serve(doc());
    await mcp(`/authorize?${await authorizeQuery(CLIENT)}`, { redirect: 'manual' });
    await testEnv.DB.prepare('UPDATE oauth_clients SET created_at = ? WHERE id = ?').bind(Date.now() - 2 * 86_400_000, CLIENT).run();
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    expect((await mcp(`/authorize?${await authorizeQuery(CLIENT)}`, { redirect: 'manual' })).status).toBe(302);
    // But not for ever: a copy more than a week old is no longer trusted.
    await testEnv.DB.prepare('UPDATE oauth_clients SET created_at = ? WHERE id = ?').bind(Date.now() - 8 * 86_400_000, CLIENT).run();
    forgetFailedClientDocuments();
    expect((await mcp(`/authorize?${await authorizeQuery(CLIENT)}`)).status).toBe(400);
  });
});

describe('MCP OAuth tokens', () => {
  it('delegates browser work through workspace OAuth and retains job ownership after renewal', async () => {
    const client = await clientId();
    const grant = await tokens(client, ['workspace'], { scope: 'workspace' });
    expect(grant.scope).toBe('workspace');
    const list = await (await toolsList(grant.access_token)).json<{ result: { tools: { name: string }[] } }>();
    expect(list.result.tools.map(t => t.name).sort()).toEqual([
      'cloud_browser_propose', 'cloud_browser_status', 'cloud_browser_stop', 'cloud_computer_propose',
      'cloud_computer_status', 'cloud_computer_withdraw', 'cloud_research_propose', 'find_freight_companies',
    ]);
    const rpc = async (auth: Tokens, method: string, params = {}) => {
      const response = await mcp('/', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth.access_token },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method, params }),
      });
      return (await response.json<{ result: { content: { text: string }[]; isError?: boolean } }>()).result;
    };
    const call = (auth: Tokens, name: string, args = {}) => rpc(auth, 'tools/call', { name, arguments: args });
    expect(await rpc(grant, 'initialize')).toMatchObject({ instructions: expect.stringContaining('cloud_research_propose') });
    expect(await rpc(grant, 'prompts/list')).toEqual({ prompts: [] });
    for (const name of ['recent', 'save_note', 'send_to_human']) {
      const denied = await call(grant, name);
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toContain('cloud workspaces only');
    }
    expect((await mcp('/v1/items', { headers: { authorization: 'Bearer ' + grant.access_token } })).status).toBe(403);
    const job = JSON.parse((await call(grant, 'cloud_browser_propose', { urls: ['https://www.python.org/'] })).content[0].text);
    expect(job.review).toContain('/app/browser#' + job.id);
    const other = await tokens(await clientId(), ['workspace'], { scope: 'read write' });
    expect(other.scope).toBe('workspace');
    expect((await call(other, 'cloud_browser_status', { id: job.id })).isError).toBe(true);
    const renewed = await (await token({ grant_type: 'refresh_token', refresh_token: grant.refresh_token,
      client_id: client, scope: 'workspace' })).json<Tokens>();
    expect(renewed.scope).toBe('workspace');
    expect(JSON.parse((await call(renewed, 'cloud_browser_status', { id: job.id })).content[0].text).state).toBe('review');
    expect(JSON.parse((await call(renewed, 'cloud_browser_stop', { id: job.id })).content[0].text).state).toBe('stopped');
  });

  it('binds automatic memory to the write grant through code exchange', async () => {
    for (const scopes of [['read'],['read','write']]) {
      const client = await clientId();
      const grant = await code(client, {scope:'read write'},scopes,'remember');
      const response = await token({grant_type:'authorization_code',code:grant,code_verifier:VERIFIER,client_id:client,redirect_uri:REDIRECT});
      const auth = await response.json<Tokens>();
      const tools = await (await toolsList(auth.access_token)).json<{result:{tools:{name:string}[]}}>();
      expect(tools.result.tools.some(t=>t.name==='remember')).toBe(scopes.includes('write'));
    }
  });

  it('grants the Mac only when the person ticks it', async () => {
    const names = async (auth: Tokens) =>
      (await (await toolsList(auth.access_token)).json<{ result: { tools: { name: string }[] } }>()).result.tools.map((tool) => tool.name);
    const without = await tokens(await clientId(), ['read'], { scope: 'read write mac' });
    expect(without.scope).toBe('read');
    expect(await names(without)).not.toContain('mac_check');
    const withMac = await tokens(await clientId(), ['read', 'mac'], { scope: 'read write mac' });
    expect(withMac.scope).toBe('read mac');
    expect(await names(withMac)).toContain('mac_check');
    // Ticked, but the client never asked for it.
    expect((await tokens(await clientId(), ['read', 'mac'], { scope: 'read' })).scope).toBe('read');
  });

  it('refuses a consent mismatch without issuing a default library grant', async () => {
    const client = await clientId();
    for (const [scope, granted] of [['workspace', 'read'], ['read', 'workspace']]) {
      const response = await consent(await authorizeQuery(client, { scope }), 'approve', [granted]);
      const target = new URL((await response.json<{ redirectTo: string }>()).redirectTo);
      expect(target.searchParams.get('error')).toBe('access_denied');
      expect(target.searchParams.has('code')).toBe(false);
    }
  });

  it('exchange a code for a working, read-only access token', async () => {
    const client = await clientId();
    const issued = await tokens(client);
    expect(issued).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'read' });
    expect(issued.access_token).toMatch(/^nt_/);
    expect(issued.refresh_token).toMatch(/^rt_/);
    const response = await toolsList(issued.access_token);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(19);

    const listed = await (await handler(McpTokensRoute, 'GET')({ request: new Request('https://eavesy.com/api/mcp-tokens'), params: {} })).json();
    expect(listed).toEqual([
      expect.objectContaining({ name: 'Claude', scopes: ['read'], expiresAt: expect.any(Number) }),
    ]);
    expect((listed as { expiresAt: number }[])[0].expiresAt).toBeGreaterThan(Date.now() + 80 * 24 * 60 * 60 * 1000);
  });

  it('stop the access and refresh tokens once the agent calls sign_out', async () => {
    const client = await clientId();
    const issued = await tokens(client);
    const signedOut = await mcp('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sign_out', arguments: {} } }),
    });
    expect(await signedOut.text()).toContain('signed_out');
    expect((await toolsList(issued.access_token)).status).toBe(401);
    const refreshed = await token({ grant_type: 'refresh_token', refresh_token: issued.refresh_token, client_id: client });
    expect(await refreshed.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('grant write only when the client asked and the user allowed it', async () => {
    const client = await clientId();
    expect((await tokens(client, ['read', 'write'])).scope).toBe('read');
    expect((await tokens(client, ['read'], { scope: 'read write' })).scope).toBe('read');
    expect((await tokens(client, ['read', 'write'], { scope: 'read write' })).scope).toBe('read write');
  });

  it('refuse a code that is reused, expired, for another client, or fails PKCE', async () => {
    const client = await clientId();
    const other = await clientId();
    const exchange = (c: string, extra: Record<string, string> = {}) =>
      token({ grant_type: 'authorization_code', code: c, code_verifier: VERIFIER, client_id: client, redirect_uri: REDIRECT, ...extra });

    const wrongVerifier = await exchange(await code(client), { code_verifier: 'c'.repeat(50) });
    expect(wrongVerifier.status).toBe(400);
    expect(await wrongVerifier.json()).toMatchObject({ error: 'invalid_grant' });

    const once = await code(client);
    expect((await exchange(once)).status).toBe(200);
    expect(await (await exchange(once)).json()).toMatchObject({ error: 'invalid_grant' });

    expect(await (await exchange(await code(client), { client_id: other })).json()).toMatchObject({ error: 'invalid_grant' });
    expect(await (await exchange(await code(client), { redirect_uri: 'https://claude.ai/other' })).json()).toMatchObject({
      error: 'invalid_grant',
    });

    const stale = await code(client);
    await testEnv.DB.prepare('UPDATE oauth_codes SET expires_at = ?').bind(Date.now() - 1).run();
    expect(await (await exchange(stale)).json()).toMatchObject({ error: 'invalid_grant' });

    expect(await (await token({ grant_type: 'password' })).json()).toMatchObject({ error: 'unsupported_grant_type' });
  });

  it('expire access tokens after an hour without sliding them forward', async () => {
    const client = await clientId();
    const issued = await tokens(client);
    const { expires_at: before } = (await testEnv.DB.prepare('SELECT expires_at FROM mcp_tokens').first<{ expires_at: number }>())!;
    expect(before).toBeLessThanOrEqual(Date.now() + 3600 * 1000);
    await toolsList(issued.access_token);
    expect((await testEnv.DB.prepare('SELECT expires_at FROM mcp_tokens').first<{ expires_at: number }>())!.expires_at).toBe(before);

    await testEnv.DB.prepare('UPDATE mcp_tokens SET expires_at = ?').bind(Date.now() - 1).run();
    const expired = await toolsList(issued.access_token);
    expect(expired.status).toBe(401);
    expect(expired.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('rotate on refresh: the new pair works and the old pair stops working', async () => {
    const client = await clientId();
    const first = await tokens(client);
    const refreshed = await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: client });
    expect(refreshed.status).toBe(200);
    const second = (await refreshed.json()) as Tokens;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await toolsList(second.access_token)).status).toBe(200);
    expect((await toolsList(first.access_token)).status).toBe(401);

    const replay = await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: client });
    expect(await replay.json()).toMatchObject({ error: 'invalid_grant' });

    const widened = await token({ grant_type: 'refresh_token', refresh_token: second.refresh_token, client_id: client, scope: 'read write' });
    expect(await widened.json()).toMatchObject({ error: 'invalid_scope' });
    // A refused scope doesn't cost the client its refresh token.
    expect((await token({ grant_type: 'refresh_token', refresh_token: second.refresh_token, client_id: client })).status).toBe(200);
  });

  it('end the connection when a spent refresh token comes back later', async () => {
    const client = await clientId();
    const other = await clientId();
    const spend = (refresh_token: string, client_id = client) => token({ grant_type: 'refresh_token', refresh_token, client_id });
    const first = await tokens(client);
    const second = (await (await spend(first.refresh_token)).json()) as Tokens;
    const third = (await (await spend(second.refresh_token)).json()) as Tokens;

    // Right after a rotation it may be the app's own retry: refused, and nothing else.
    expect(await (await spend(second.refresh_token)).json()).toMatchObject({ error: 'invalid_grant' });
    expect((await toolsList(third.access_token)).status).toBe(200);

    await testEnv.DB.prepare('UPDATE mcp_tokens SET expires_at = expires_at - 61000').run();
    // Only a refresh token this connection was given can end it, from the app it was given to.
    expect((await spend(first.refresh_token, other)).status).toBe(400);
    const { id } = (await testEnv.DB.prepare('SELECT id FROM mcp_tokens').first<{ id: string }>())!;
    expect((await spend(`rt_${id}.${'a'.repeat(64)}`)).status).toBe(400);
    expect((await spend(`rt_${'a'.repeat(64)}.${'a'.repeat(64)}`)).status).toBe(400);
    expect((await spend('rt_' + 'a'.repeat(64))).status).toBe(400);
    expect((await toolsList(third.access_token)).status).toBe(200);

    // However many rotations ago it was spent.
    expect(await (await spend(first.refresh_token)).json()).toMatchObject({ error: 'invalid_grant' });
    expect((await toolsList(third.access_token)).status).toBe(401);
    expect(await (await spend(third.refresh_token)).json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('keep a connection made before refresh tokens had a family', async () => {
    const client = await clientId();
    await tokens(client);
    const old = 'rt_' + 'b'.repeat(64);
    await testEnv.DB.prepare('UPDATE mcp_tokens SET refresh_hash = ?').bind(await sha256Hex(old)).run();
    const spend = (refresh_token: string) => token({ grant_type: 'refresh_token', refresh_token, client_id: client });
    const refreshed = (await (await spend(old)).json()) as Tokens;
    expect(refreshed.refresh_token).toMatch(/^rt_[0-9a-f]{64}\.[0-9a-f]{64}$/);
    // From then on it is protected like any other.
    const next = (await (await spend(refreshed.refresh_token)).json()) as Tokens;
    await testEnv.DB.prepare('UPDATE mcp_tokens SET expires_at = expires_at - 61000').run();
    expect((await spend(refreshed.refresh_token)).status).toBe(400);
    expect((await toolsList(next.access_token)).status).toBe(401);
  });

  it('stop working, refresh included, once the connection is revoked in settings', async () => {
    const client = await clientId();
    const issued = await tokens(client);
    const { id } = (await testEnv.DB.prepare('SELECT id FROM mcp_tokens').first<{ id: string }>())!;
    await handler(McpTokensRoute, 'DELETE')({
      request: new Request('https://eavesy.com/api/mcp-tokens', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      }),
      params: {},
    });
    expect((await toolsList(issued.access_token)).status).toBe(401);
    const refreshed = await token({ grant_type: 'refresh_token', refresh_token: issued.refresh_token, client_id: client });
    expect(await refreshed.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('replace the earlier connection when the same client authorizes again', async () => {
    const client = await clientId();
    const first = await tokens(client);
    const second = await tokens(client);
    expect((await toolsList(first.access_token)).status).toBe(401);
    expect((await toolsList(second.access_token)).status).toBe(200);
    const active = await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE revoked_at IS NULL').first<{ n: number }>();
    expect(active?.n).toBe(1);
  });

  it('leave pasted bearer tokens working alongside OAuth', async () => {
    const minted = await handler(McpTokensRoute, 'POST')({
      request: new Request('https://eavesy.com/api/mcp-tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Codex' }),
      }),
      params: {},
    });
    const { token: pasted } = (await minted.json()) as { token: string };
    await tokens(await clientId());
    expect((await toolsList(pasted)).status).toBe(200);
  });
});
