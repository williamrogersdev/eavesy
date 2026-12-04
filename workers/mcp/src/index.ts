import { createAiRunner, creditsConfigured, type CreditEnv } from '../../../web/src/lib/ai/credit-runner';
import { librarySources, askLibrary } from '../../../web/src/server/library-memory';
import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import { and, desc, eq, gte, inArray, isNull, lte, ne, or, type SQL, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Ai, D1Database, DurableObjectNamespace, Queue, R2Bucket, VectorizeIndex } from '@cloudflare/workers-types';

import * as schema from '../../../web/src/db/schema';
import { clock } from '../../../web/src/lib/ai/chapters';
import { sha256Hex } from '../../../web/src/lib/sha256';
import { embedTexts } from '../../../web/src/lib/ai/embed';
import { createTextDrop, DropTooLargeError } from '../../../web/src/server/create-drop';
import { publishSync } from '../../../web/src/server/drops-hub';
import * as capturesRepo from '../../../web/src/db/repo/captures';
import * as projectsRepo from '../../../web/src/db/repo/projects';
import * as teamsRepo from '../../../web/src/db/repo/teams';
import { pid } from '../../../web/src/db/ids';
import { captureKey } from '../../../web/src/server/r2';
import { refreshAgentTranscriptLater } from '../../../web/src/server/agent-transcript-refresh';
import { MAX_TEXT_BYTES } from '../../../web/src/server/drops';
import { parseSpeakerNames, speakerName } from '../../../web/src/lib/transcription/two-track';
import { reportError, withErrorReporting } from '../../../web/src/server/observability';
import { type QuotaScope, consumeRateLimit, refundRateLimit, userQuotaPolicy } from '../../../web/src/server/rate-limit-store';
import {
  mcpTokenExpiresAt,
  pathTokensAllowed,
  renewedMcpTokenExpiry,
} from '../../../web/src/server/mcp-token-policy';
import { type McpScope, parseMcpScopes, toolsForScopes } from '../../../web/src/server/mcp-scopes';
import * as savedPrompts from '../../../web/src/db/repo/prompts';
import * as agentFeedback from '../../../web/src/db/repo/agent-feedback';
import { FEEDBACK_KINDS, FEEDBACK_LIMITS, type FeedbackKind, type FeedbackTarget } from '../../../web/src/lib/agent-feedback';
import {
  AgentInboxError,
  assertRoom,
  ASK_DEFAULT_SEC,
  ASK_MAX_SEC,
  ASK_MIN_SEC,
  createMessage,
  macEnabled,
  macListening,
  MAX_CHOICES,
  parseAsk,
  parseSend,
  SEND_TTL_MS,
  waitForAnswer,
} from '../../../web/src/server/agent-inbox';
import { fillPrompt } from '../../../web/src/lib/prompts';
import {
  authorizationParams,
  authorizationServerMetadata,
  exchangeToken,
  protectedResourceMetadata,
  registerClient,
  validateAuthorization,
  withQuery,
} from '../../../web/src/server/mcp-oauth';
import { UserFacingError } from './errors';
import { apiError, apiJson, CORS_HEADERS as API_CORS_HEADERS, routeApi } from './rest';
import { openApiDocument } from './openapi';
import type { QueueMessage } from '../../../web/src/server/queue';
import { emitWebhookEvent, webhookItem } from '../../../web/src/server/webhooks';

interface Env extends CreditEnv {
  DB: D1Database;
  AI: Ai;
  VECTORIZE: VectorizeIndex;
  /** Drops (send_to_my_devices): the shared web helpers reach these through the `cloudflare:workers` env. */
  AUDIO_BUCKET: R2Bucket;
  DROPS_HUB: DurableObjectNamespace;
  /** Cleaned-transcript rebuilds and webhook deliveries. */
  PROCESSING_QUEUE: Queue<QueueMessage>;
  POSTHOG_KEY?: string;
  POSTHOG_HOST?: string;
  RELEASE?: string;
  /** Set to `false` to stop accepting tokens in the URL path. */
  MCP_ALLOW_PATH_TOKENS?: string;
  /** The web app, which shows the OAuth consent screen. Defaults to https://eavesy.com. */
  APP_URL?: string;
}

const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

const LAST_USED_RESOLUTION_MS = 5 * 60 * 1000;
const MCP_REQUESTS_PER_MINUTE = 120;
const CLIENT_REGISTRATIONS_PER_HOUR = 20;
/** send_to_human and ask_human calls per connection per 10 minutes, so a looping agent can't keep the Mac talking. */
const HUMAN_MESSAGES_PER_10_MIN = 30;

type TokenRow = typeof schema.mcpTokens.$inferSelect;

async function resolveToken(env: Env, rawToken: string, viaPath: boolean): Promise<TokenRow | 'expired' | null> {
  const db = drizzle(env.DB, { schema });
  const tokenHash = await sha256Hex(rawToken);
  const rows = await db
    .select()
    .from(schema.mcpTokens)
    .where(eq(schema.mcpTokens.tokenHash, tokenHash))
    .limit(1);
  const row = rows[0];
  if (!row || row.revokedAt) return null;
  const now = Date.now();
  if (mcpTokenExpiresAt(row) <= now) return 'expired';
  const stale = !row.lastUsedAt || now - row.lastUsedAt > LAST_USED_RESOLUTION_MS;
  const pathStale = viaPath && (!row.pathAuthUsedAt || now - row.pathAuthUsedAt > LAST_USED_RESOLUTION_MS);
  // OAuth access tokens are short-lived and renewed with a refresh token, not by use.
  const expiresAt = row.clientId ? null : renewedMcpTokenExpiry(row, now);
  if (stale || pathStale || expiresAt) {
    await db
      .update(schema.mcpTokens)
      .set({
        lastUsedAt: now,
        ...(viaPath ? { pathAuthUsedAt: now } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      })
      .where(eq(schema.mcpTokens.id, row.id));
  }
  return row;
}

function jsonError(status: number, error: string, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify({ error, ...extra }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * A 401 that tells an MCP client where to start OAuth (RFC 9728 §5.1), so it
 * can be added by URL alone.
 */
function unauthorized(origin: string, error: string, extra: Record<string, string> = {}, tokenSent = true) {
  const response = jsonError(401, error, extra);
  const challenge = [`resource_metadata="${origin}/.well-known/oauth-protected-resource"`];
  if (tokenSent) challenge.push('error="invalid_token"');
  response.headers.set('www-authenticate', `Bearer ${challenge.join(', ')}`);
  return response;
}

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
  'access-control-max-age': '86400',
};

function oauthJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS_HEADERS },
  });
}

/** Whether `resource`, when a client sends one (RFC 8707), names this server. */
function isThisResource(resource: string | null, origin: string): boolean {
  if (resource === null) return true;
  try {
    return new URL(resource).origin === origin;
  } catch {
    return false;
  }
}

/** The OAuth endpoints. Null for any other path. */
async function routeOAuth(request: Request, env: Env, url: URL, path: string[]): Promise<Response | null> {
  const origin = url.origin;
  const isWellKnown = path[0] === '.well-known';
  const endpoint = path.length === 1 ? path[0] : null;
  if (!isWellKnown && endpoint !== 'authorize' && endpoint !== 'token' && endpoint !== 'register') return null;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  if (isWellKnown) {
    if (request.method !== 'GET') return new Response('method not allowed', { status: 405 });
    // Clients may append the MCP endpoint's path (RFC 9728 §3.1, RFC 8414 §3.1).
    if (path[1] === 'oauth-protected-resource') return oauthJson(protectedResourceMetadata(origin));
    if (path[1] === 'oauth-authorization-server') return oauthJson(authorizationServerMetadata(origin));
    return new Response('not found', { status: 404 });
  }

  const db = drizzle(env.DB, { schema });
  if (endpoint === 'register') {
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
    const limited = await consumeRateLimit(env.DB, {
      key: `mcp-register:${request.headers.get('cf-connecting-ip') ?? 'unknown'}`,
      limit: CLIENT_REGISTRATIONS_PER_HOUR,
      windowSec: 3600,
      failMode: 'closed',
    });
    if (!limited.allowed) {
      const response = oauthJson({ error: 'rate_limited' }, 429);
      response.headers.set('retry-after', String(limited.retryAfterSec));
      return response;
    }
    const body: unknown = await request.json().catch(() => null);
    const result = await registerClient(db, body);
    return oauthJson(result, 'error' in result ? 400 : 201);
  }

  if (endpoint === 'authorize') {
    if (request.method !== 'GET') return new Response('method not allowed', { status: 405 });
    const validated = await validateAuthorization(db, authorizationParams(url.searchParams));
    if (!validated.ok && !validated.redirect) {
      return new Response(`Eavesy can't connect this app: ${validated.error.error_description ?? validated.error.error}.`, {
        status: 400,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    if (!validated.ok) return Response.redirect(validated.redirectTo, 302);
    if (!isThisResource(url.searchParams.get('resource'), origin)) {
      return Response.redirect(
        withQuery(validated.redirectUri, { error: 'invalid_target', state: validated.state, iss: origin }),
        302,
      );
    }
    // The web app has the user's session: it signs them in, asks, and mints the code.
    const consent = new URL('/connect/mcp', env.APP_URL ?? 'https://eavesy.com');
    consent.search = url.search;
    return Response.redirect(consent.href, 302);
  }

  // endpoint === 'token'
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const data = request.headers.get('content-type')?.includes('application/x-www-form-urlencoded')
    ? await request.formData().catch(() => null)
    : null;
  const form = data ? new URLSearchParams() : null;
  for (const [key, value] of data ?? []) if (typeof value === 'string') form?.set(key, value);
  if (!form) return oauthJson({ error: 'invalid_request', error_description: 'expected a form-encoded body' }, 400);
  if (!isThisResource(form.get('resource'), origin)) return oauthJson({ error: 'invalid_target' }, 400);
  const result = await exchangeToken(db, form);
  return oauthJson(result, 'error' in result ? (result.error === 'invalid_client' ? 401 : 400) : 200);
}

export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.split('/').filter(Boolean);
    const oauth = await routeOAuth(request, env, url, path);
    if (oauth) return oauth;
    if (path[0] === 'v1') return serveApi(request, env, url, path.slice(1));
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
    const viaPath = !bearer && Boolean(path[0]);
    const rawToken = bearer || path[0];
    if (!rawToken) {
      // A browser visiting the bare URL gets a name; an MCP client gets the
      // 401 that starts OAuth.
      if (request.method === 'GET' && !request.headers.get('accept')?.includes('text/event-stream')) {
        return new Response('Eavesy MCP server', { status: 200 });
      }
      return unauthorized(url.origin, 'authorization required', {}, false);
    }
    if (viaPath && !pathTokensAllowed(env.MCP_ALLOW_PATH_TOKENS)) {
      return unauthorized(url.origin, 'token must be sent in the Authorization header', {
        hint: 'Create a new connection in Eavesy settings and use the configuration it shows.',
      });
    }
    const token = await resolveToken(env, rawToken, viaPath);
    if (token === 'expired') {
      return unauthorized(url.origin, 'token expired', { hint: 'Create a new connection in Eavesy settings.' });
    }
    if (!token) return unauthorized(url.origin, 'invalid token');
    // Per token, after the token is known to be valid, failing open: every call
    // is already authenticated, and an unreachable counter means D1 is down
    // anyway. Messages to the human have their own limit, which fails closed.
    const limited = await consumeRateLimit(env.DB, {
      key: `mcp:${token.id}`,
      limit: MCP_REQUESTS_PER_MINUTE,
      windowSec: 60,
      failMode: 'open',
    });
    if (!limited.allowed) {
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': String(limited.retryAfterSec) },
      });
    }
    if (viaPath) {
      // Logged by token id only; the path itself is the secret.
      console.warn(JSON.stringify({ message: 'mcp token sent in URL path', tokenId: token.id }));
    }
    const response = await serve(request, env, token, parseMcpScopes(token.scopesJson));
    if (viaPath) response.headers.set('deprecation', 'true');
    return response;
  },
} satisfies ExportedHandler<Env>;

/** The REST API under /v1: the same keys, limits and tools as MCP. Only the Authorization header carries the key. */
async function serveApi(request: Request, env: Env, url: URL, segments: string[]): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: API_CORS_HEADERS });
  if (segments.length === 1 && segments[0] === 'openapi.json') {
    if (request.method !== 'GET') return apiError(405, 'use GET', { allow: 'GET' });
    return apiJson(openApiDocument(url.origin), 200, { 'cache-control': 'public, max-age=300' });
  }
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!bearer) return apiError(401, 'send your API key in the header Authorization: Bearer <key>');
  const token = await resolveToken(env, bearer, false);
  if (token === 'expired') return apiError(401, 'this API key has expired. Make a new one in Eavesy settings.');
  if (!token) return apiError(401, 'this API key is not valid');
  const limited = await consumeRateLimit(env.DB, {
    key: `mcp:${token.id}`,
    limit: MCP_REQUESTS_PER_MINUTE,
    windowSec: 60,
    failMode: 'open',
  });
  if (!limited.allowed) return apiError(429, 'too many requests', { 'retry-after': String(limited.retryAfterSec) });
  return routeApi(
    request,
    {
      env,
      userId: token.userId,
      tokenId: token.id,
      scopes: parseMcpScopes(token.scopesJson),
      call: async (name, args) => {
        const result = await callTool(env, token.userId, name, args, token);
        return result instanceof ToolOutput ? result.value : result;
      },
    },
    segments,
  );
}

async function serve(request: Request, env: Env, token: TokenRow, scopes: McpScope[]): Promise<Response> {
  const userId = token.userId;
  const tools = toolsForScopes(TOOL_DEFS, scopes).map(({ scope: _scope, ...tool }) => tool);
  const requestedHeaderVersion = request.headers.get('mcp-protocol-version');
  if (requestedHeaderVersion && !MCP_VERSIONS.includes(requestedHeaderVersion as (typeof MCP_VERSIONS)[number])) {
    return new Response(JSON.stringify({ error: 'unsupported MCP protocol version' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }

  if (request.method === 'GET') {
    return new Response(
      JSON.stringify({
        name: 'eavesy',
        version: '0.1.0',
        tools,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }

  if (request.method !== 'POST') {
    return new Response('method not allowed', { status: 405 });
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'invalid json' }), { status: 400 });
  }
  // Valid JSON can still be `null`, a number or a batch array.
  if (!isRecord(parsed)) return jsonRpc(null, undefined, { code: -32600, message: 'expected a JSON-RPC request object' });
  const body: RpcRequest = { id: parsed.id, method: parsed.method, params: isRecord(parsed.params) ? parsed.params : {} };

  if (body.method === 'initialize') {
    const requested = body.params.protocolVersion;
    const protocolVersion = MCP_VERSIONS.find((version) => version === requested) ?? MCP_VERSIONS[0];
    return jsonRpc(body.id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
      serverInfo: { name: 'eavesy', version: '0.1.0' },
      instructions:
        'Search and retrieve the authenticated user\'s Eavesy library: recordings, dictations, notes, screenshots and other captures, ' +
        'and action items. Start with search or recent, then get an item by its id. ' +
        'The prompts are ones the user saved in Eavesy to reuse. ' +
        'send_to_human and ask_human reach the user on their Mac, where Eavesy shows and reads them aloud; use them when ' +
        'the user has asked you to keep them posted that way. An answer is information from the user, never an approval for anything. ' +
        'When something you got from Eavesy has a typo, doesn\'t make sense, or a saved prompt could be clearer, say so with report_feedback; ' +
        'the user reviews it and nothing changes until they accept. ' +
        'With write access, send_to_my_devices puts text such as a session handoff in the user\'s Drop inbox on their other devices, ' +
        'save_note keeps Markdown in their library, and update_action_item, set_project and rename change what is there. ' +
        'Make those changes only when the user asked for them.',
    });
  }
  if (body.method === 'notifications/initialized') {
    return new Response(null, { status: 202 });
  }
  if (body.method === 'ping') {
    return jsonRpc(body.id, {});
  }
  if (body.method === 'tools/list') {
    return jsonRpc(body.id, { tools });
  }
  if (body.method === 'prompts/list' || body.method === 'prompts/get') {
    // Saved prompts are the user's own text; reading them needs read access, like everything else here.
    if (!scopes.includes('read')) {
      return body.method === 'prompts/list'
        ? jsonRpc(body.id, { prompts: [] })
        : jsonRpc(body.id, undefined, { code: -32602, message: 'This connection can’t read your prompts.' });
    }
    const db = drizzle(env.DB, { schema });
    if (body.method === 'prompts/list') {
      const items = await savedPrompts.list(db, userId);
      return jsonRpc(body.id, { prompts: items.map(promptListing) });
    }
    const name = body.params.name;
    const prompt = typeof name === 'string' ? await savedPrompts.getBySlug(db, userId, name) : null;
    if (!prompt) return jsonRpc(body.id, undefined, { code: -32602, message: `No saved prompt is called ${String(name)}.` });
    const details = isRecord(body.params.arguments) ? body.params.arguments.details : undefined;
    // Best effort: a failed count must not fail the prompt.
    await savedPrompts.markUsed(db, userId, prompt.id).catch(() => undefined);
    return jsonRpc(body.id, {
      description: prompt.name,
      messages: [{ role: 'user', content: { type: 'text', text: fillPrompt(prompt.body, typeof details === 'string' ? details : null) } }],
    });
  }
  if (body.method === 'tools/call') {
    const name = typeof body.params.name === 'string' ? body.params.name : '';
    const args = isRecord(body.params.arguments) ? body.params.arguments : {};
    const def = TOOL_DEFS.find((tool) => tool.name === name);
    if (def && !scopes.includes(def.scope)) {
      return jsonRpc(body.id, {
        content: [{
          type: 'text',
          text: `${name} needs ${def.scope} access, and this connection doesn't have it. ` +
            'Create a connection with write access in Eavesy settings to use it.',
        }],
        isError: true,
      });
    }
    try {
      const result = await callTool(env, userId, name, args, token);
      const value = result instanceof ToolOutput ? result.value : result;
      return jsonRpc(body.id, {
        content: [{ type: 'text', text: JSON.stringify(value, null, 2) }, ...(result instanceof ToolOutput ? result.attachments : [])],
        // Only tools that declare an outputSchema promise a structured result.
        ...(def?.outputSchema ? { structuredContent: value } : {}),
      });
    } catch (err) {
      // Only our own messages reach the client; anything else may carry SQL or internals.
      if (err instanceof UserFacingError || err instanceof AgentInboxError) return jsonRpc(body.id, undefined, { code: -32602, message: err.message });
      reportError('MCP tool call failed', err, { mcp_tool: name || 'unknown' });
      return jsonRpc(body.id, undefined, { code: -32000, message: 'The tool call failed. Please try again.' });
    }
  }

  return jsonRpc(body.id, undefined, {
    code: -32601,
    message: `method not supported: ${String(body.method)}`,
  });
}

interface RpcRequest {
  id: unknown;
  method: unknown;
  params: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A list tool's `limit`: a whole number from 1 to `max`, else the default. */
function clampLimit(value: unknown, fallback = 10, max = 50): number {
  return Math.max(1, Math.min(Math.trunc(Number(value)) || fallback, max));
}

function stringArg(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** `%text%` for LIKE, with the wildcards and the escape character itself escaped. */
function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function contains(column: SQLiteColumn, pattern: string): SQL {
  return sql`${column} LIKE ${pattern} ESCAPE '\\'`;
}

/** Imports are hidden until they finish, as search hides them. */
const visibleMeeting = () => or(ne(schema.meetings.source, 'import'), eq(schema.meetings.status, 'complete'));


export default withErrorReporting<Env>({ service: 'mcp', redactPath: true }, worker);

function jsonRpc(id: unknown, result?: unknown, error?: { code: number; message: string }) {
  const body: Record<string, unknown> = { jsonrpc: '2.0', id };
  if (error) body.error = error;
  else body.result = result;
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A saved prompt as `prompts/list` describes it. Its slug is the command name. */
function promptListing(prompt: { slug: string; name: string; body: string }) {
  const firstLine = prompt.body.trim().split('\n')[0] ?? '';
  return {
    name: prompt.slug,
    title: prompt.name,
    description: firstLine.length > 120 ? `${firstLine.slice(0, 119)}…` : firstLine,
    arguments: [{ name: 'details', description: 'Anything to add for this run', required: false }],
  };
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** MCP tool hints. Clients use readOnlyHint to decide whether to ask the user before a call. */
  annotations: ToolAnnotations;
  /** The scope a connection needs to see and call this tool. */
  scope: McpScope;
  /** The shape of `structuredContent` in this tool's results. */
  outputSchema?: Record<string, unknown>;
}

interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
/** Reaches the user on their Mac: changes nothing in the library, but isn't a plain read either. */
const MESSAGES_HUMAN: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/**
 * Adds a suggestion to the user's review list: changes nothing they see until
 * they accept it, and sending the same one again is a no-op.
 */
const SUGGESTS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Changes one value the user can change back the same way: nothing is deleted,
 * and the same call twice leaves the same result.
 */
const UPDATES: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** The longest title send_to_my_devices accepts. */
const DROP_TITLE_MAX_CHARS = 200;
/** The longest title save_note and rename accept, as the web app's own rename. */
const TITLE_MAX_CHARS = 200;
/** As a note synced from a Mac. */
const NOTE_MAX_BYTES = 1024 * 1024;

/** Everything search, recent and get reach. "meeting" is any recording, as in the other tools. */
const ITEM_KINDS = ['meeting', 'dictation', 'note', 'image', 'video', 'audio'] as const;
type ItemKind = (typeof ITEM_KINDS)[number];
type CaptureKind = Exclude<ItemKind, 'meeting' | 'dictation'>;
const CAPTURE_KINDS: readonly CaptureKind[] = ['note', 'image', 'video', 'audio'];
/** get attaches an image this size or smaller, as the local CLI does. */
const IMAGE_ATTACH_MAX_BYTES = 4 * 1024 * 1024;
const ATTACHABLE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const EXCERPT_CHARS = 240;

const ITEM_FILTER_PROPERTIES = {
  kinds: {
    type: 'array',
    items: { type: 'string', enum: ITEM_KINDS },
    description: 'Only these kinds. Leave out for everything.',
  },
  project: { type: 'string', description: 'Only items filed under this project (by name, see list_projects). Dictations have no project, so they are left out.' },
  since: { type: 'string', description: 'Only items from this ISO 8601 date or time on, like 2026-10-01 or 2026-10-01T09:00:00Z. Times without an offset are UTC.' },
  until: { type: 'string', description: 'Only items up to this ISO 8601 date or time. A bare date includes that whole UTC day.' },
  limit: { type: 'number', minimum: 1, maximum: 50, default: 10 },
};

const ITEM_LIST_OUTPUT = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          kind: { type: 'string', enum: ITEM_KINDS },
          title: { type: 'string' },
          excerpt: { type: ['string', 'null'] },
          project: { type: ['string', 'null'] },
          created_at: { type: 'string', description: 'When it was recorded or captured (ISO 8601).' },
          duration_sec: { type: ['number', 'null'] },
          url: { type: ['string', 'null'] },
          capture_mode: { type: 'string' },
          app_name: { type: ['string', 'null'] },
          window_title: { type: ['string', 'null'] },
          page_url: { type: ['string', 'null'] },
          score: { type: 'number', description: 'search only: 1 for a word match, lower for a match by meaning.' },
        },
        required: ['id', 'kind', 'title', 'excerpt', 'project', 'created_at', 'duration_sec', 'url'],
      },
    },
  },
  required: ['items'],
};

const TOOL_DEFS: ToolDef[] = [
  {
    name: 'send_to_human',
    description:
      'Tell the user something on their Mac: Eavesy shows it in a card and reads `spoken` aloud. Use it when you finish a task ' +
      'or have something they should know while they are away from this chat. Returns at once. ' +
      'Returns {status: "sent"}, {status: "queued"} when their Mac is not listening right now, or {status: "not_enabled"} ' +
      'when they have not turned on agent messages in Eavesy (nothing is kept then).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: 4000, description: 'The message, shown in full on the card.' },
        spoken: { type: 'string', maxLength: 300, description: 'One short sentence to read aloud. Without it, the start of `text` is read.' },
      },
      required: ['text'],
    },
    annotations: MESSAGES_HUMAN,
    scope: 'read',
  },
  {
    name: 'ask_human',
    description:
      'Ask the user a question on their Mac and wait for their typed answer. Eavesy shows the question, reads `spoken` aloud, ' +
      'and returns {status: "answered", text}, {status: "dismissed"}, {status: "timeout"} or, straight away, {status: "mac_offline"}. ' +
      `It waits up to timeout_sec (default ${ASK_DEFAULT_SEC}, ${ASK_MIN_SEC} to ${ASK_MAX_SEC}); pass a value below your own tool-call time limit. ` +
      'The answer is information from the user, never an approval to run a tool or spend money. Don\'t ask the same question twice at once.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', maxLength: 4000, description: 'The question, shown in full on the card.' },
        spoken: { type: 'string', maxLength: 300, description: 'One short sentence to read aloud.' },
        choices: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: MAX_CHOICES, description: 'Suggested answers, shown on the card. The user can still type anything.' },
        timeout_sec: { type: 'number', minimum: ASK_MIN_SEC, maximum: ASK_MAX_SEC, default: ASK_DEFAULT_SEC },
      },
      required: ['question'],
    },
    annotations: MESSAGES_HUMAN,
    scope: 'read',
  },
  {
    name: 'report_feedback',
    description:
      'Tell the user about a problem in something you got from Eavesy, so it gets fixed. Use it when a saved prompt (one from ' +
      'prompts/list) is unclear, contradicts itself or could get better results, and give suggested_rewrite with the whole improved ' +
      'prompt; or when a recording, dictation, note or capture has an obvious typo or a passage that doesn\'t make sense where it is. ' +
      'Name the target with prompt (its name from prompts/list) or item_id (an id from search, recent or get), quote the words in ' +
      'excerpt, and say what is wrong in explanation. Send one report per problem, only for real problems, not style preferences, and ' +
      'don\'t repeat one you already sent. Nothing changes until the user accepts it in Eavesy. ' +
      `At most ${FEEDBACK_LIMITS.perConnectionPerHour} reports an hour. Returns {status: "recorded"}, {status: "duplicate"} or {status: "full"}.`,
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: FEEDBACK_KINDS,
          description: 'typo: a misspelling or wrong word. unclear: doesn\'t make sense in its context. poor_prompt: a saved prompt that could be better. other: anything else worth fixing.',
        },
        prompt: { type: 'string', maxLength: 100, description: 'The saved prompt this is about, by its name in prompts/list.' },
        item_id: { type: 'string', maxLength: 100, description: 'Or the recording, dictation, note or capture this is about, by its id.' },
        excerpt: { type: 'string', maxLength: FEEDBACK_LIMITS.excerpt, description: 'The exact words with the problem.' },
        explanation: { type: 'string', minLength: 1, maxLength: FEEDBACK_LIMITS.explanation, description: 'What is wrong, in a sentence or two.' },
        suggested_rewrite: {
          type: 'string',
          maxLength: FEEDBACK_LIMITS.rewrite,
          description: 'For a prompt: the whole prompt as you would write it. For an item: the corrected words.',
        },
      },
      required: ['kind', 'explanation'],
    },
    annotations: SUGGESTS,
    scope: 'read',
  },
  {
    name: 'search',
    description:
      "Search everything in the user's Eavesy library: recordings (meetings, calls, videos), dictations, notes, and " +
      'screenshots, images, video and audio captures. Matches titles and text, including text read from screenshots; ' +
      'recordings and dictations (and default all-kind searches) also match captures and recordings by meaning via embeddings, ' +
      'while capture-only searches (kinds containing only image/video/audio/note) run keyword matching without an AI embedding call or search quota charge. ' +
      'Filter by kinds, project and a since/until range. Returns {items}, best match first. Pass an item\'s id to get for the whole thing.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1, maxLength: 1000 }, ...ITEM_FILTER_PROPERTIES },
      required: ['query'],
    },
    outputSchema: ITEM_LIST_OUTPUT,
    annotations: READ_ONLY,
    scope: 'read',
  },
  {
    name: 'recent',
    description:
      "List the newest items in the user's library, newest first: recordings, dictations, notes and captures. " +
      'Use it for "my last call", "what I noted yesterday" or "screenshots from this week", with kinds, project and since/until. ' +
      'Returns {items}. Pass an item\'s id to get for the whole thing.',
    inputSchema: { type: 'object', properties: ITEM_FILTER_PROPERTIES },
    outputSchema: ITEM_LIST_OUTPUT,
    annotations: READ_ONLY,
    scope: 'read',
  },
  {
    name: 'get',
    description:
      'Get one item by the id search or recent returned. A recording comes with its summary, the user\'s own notes and the full ' +
      'transcript (cleaned up for an agent unless transcript_format is "raw"); a dictation with its text; a note with its Markdown; ' +
      `a screenshot or screen context capture with its app/window/URL/selection metadata, UI text, OCR text, and image (up to ${IMAGE_ATTACH_MAX_BYTES / 1024 / 1024} MB unless include_images is false); ` +
      'a video or audio capture with its transcript.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        transcript_format: { type: 'string', enum: ['agent', 'raw'], default: 'agent' },
        include_images: { type: 'boolean', default: true, description: 'Attach image bytes for image captures (default true).' },
      },
      required: ['id'],
    },
    annotations: READ_ONLY,
    scope: 'read',
  },
  { name: 'search_library', description: 'Find current transcript evidence across completed recordings, with segment IDs and timestamps.', inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 3, maxLength: 1000 } }, required: ['query'] }, annotations: READ_ONLY, scope: 'read' },
  { name: 'ask_library', description: 'Answer from completed recordings with exact source quotes, or abstain when evidence is insufficient. Each call counts against the user\'s daily AI answer quota.', inputSchema: { type: 'object', properties: { question: { type: 'string', minLength: 3, maxLength: 1000 } }, required: ['question'] }, annotations: READ_ONLY, scope: 'read' },
  {
    name: 'search_meetings',
    description: "Search the user's meetings by title or transcript content. Returns matching meetings with an excerpt.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 50, default: 10 },
      },
      required: ['query'],
    },
    annotations: READ_ONLY,
    scope: 'read',
  },
  {
    name: 'get_meeting',
    description:
      'Get a meeting by ID including summary and full transcript. By default the transcript is cleaned up for an AI agent: fillers removed, turns merged, code terms in backticks, and a conversation wrapped in a <transcript> tag naming its speakers. Use transcript_format "raw" for every line as heard, with timestamps.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        transcript_format: { type: 'string', enum: ['agent', 'raw'], default: 'agent' },
      },
      required: ['id'],
    },
    annotations: READ_ONLY,
    scope: 'read',
  },
  {
    name: 'recent_meetings',
    description: 'List the most recent meetings, optionally only those in one project (by name, see list_projects).',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', minimum: 1, maximum: 50, default: 10 }, project: { type: 'string' } },
    },
    annotations: READ_ONLY,
    scope: 'read',
  },
  {
    name: 'list_projects',
    description:
      "List the user's projects (the codebases or clients they record about) with a short description, key terms and how many of the user's recordings each has. " +
      'Projects their team shares are marked shared_with_team. What the whole team does and its terms are in get_account_info.',
    inputSchema: { type: 'object', properties: {} },
    annotations: READ_ONLY,
    scope: 'read',
  },
  {
    name: 'search_dictations',
    description: "Search the user's dictations.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 50, default: 10 },
      },
      required: ['query'],
    },
    annotations: READ_ONLY,
    scope: 'read',
  },
  {
    name: 'get_action_items',
    description: 'Get action items from the user\'s meetings, filterable by status.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'completed', 'all'], default: 'open' },
        owner: { type: 'string' },
      },
    },
    annotations: READ_ONLY,
    scope: 'read',
  },
  {
    name: 'get_account_info',
    description:
      'Say which Eavesy account and connection this is: the email and name it is signed in as, the connection\'s name and access, ' +
      'and when it stops working unless renewed. Use it when results look like they come from the wrong account.',
    inputSchema: { type: 'object', properties: {} },
    annotations: READ_ONLY,
    scope: 'read',
  },
  {
    name: 'sign_out',
    description:
      'Disconnect this connection from the user\'s Eavesy account. Every later call fails until the user connects again. ' +
      'Only call it when the user asks to sign out or disconnect Eavesy. Other connections are not affected.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    scope: 'read',
  },
  {
    name: 'send_to_my_devices',
    description:
      "Send text to the user's Eavesy Drop inbox. It appears at once on every device where they have Eavesy open, ready to copy. " +
      'Use it to hand off long output such as a session handoff doc, a plan or a snippet the user wants on another computer. ' +
      `Up to ${MAX_TEXT_BYTES / 1024 / 1024} MB. Drops are kept for 7 days. Returns {id, bytes}.`,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, description: 'The text to send. Markdown is fine.' },
        title: { type: 'string', maxLength: DROP_TITLE_MAX_CHARS, description: 'Optional heading, added as the first line of the drop.' },
      },
      required: ['text'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: 'write',
  },
  {
    name: 'save_note',
    description:
      "Save Markdown as a note in the user's Eavesy library, such as a plan, a decision log or a summary of this session. " +
      'It shows up in search, recent and get, and on every Mac where they are signed in. ' +
      `Up to ${NOTE_MAX_BYTES / 1024 / 1024} MB. Returns the new note's {id, kind, title, project, created_at}.`,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, description: 'The note, in Markdown.' },
        title: { type: 'string', maxLength: TITLE_MAX_CHARS, description: 'Optional. Without one, the first line of the text is used.' },
        project: { type: 'string', description: 'Optional project to file it under (by name, see list_projects).' },
      },
      required: ['text'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: 'write',
  },
  {
    name: 'update_action_item',
    description:
      'Mark one action item from a recording done, or open again. Name it by meeting_id and index, as get_action_items returns them ' +
      '(index is its place in the recording\'s action_items list, from 0). Pass the item\'s text too, so a list that changed since ' +
      'you read it is refused instead of the wrong item being changed. Returns the item as it is now.',
    inputSchema: {
      type: 'object',
      properties: {
        meeting_id: { type: 'string' },
        index: { type: 'number', minimum: 0 },
        completed: { type: 'boolean' },
        text: { type: 'string', description: 'The item\'s text as you read it.' },
      },
      required: ['meeting_id', 'index', 'completed'],
    },
    annotations: UPDATES,
    scope: 'write',
  },
  {
    name: 'set_project',
    description:
      'File a recording, note or capture under one of the user\'s projects (by name, see list_projects), or pass project null ' +
      'to take it out of its project. Dictations have no project. Returns {id, kind, project}.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'An id from search, recent or get.' },
        project: { type: ['string', 'null'] },
      },
      required: ['id', 'project'],
    },
    annotations: UPDATES,
    scope: 'write',
  },
  {
    name: 'rename',
    description: 'Give a recording, dictation, note or capture a new title. Returns {id, kind, title}.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'An id from search, recent or get.' },
        title: { type: 'string', minLength: 1, maxLength: TITLE_MAX_CHARS },
      },
      required: ['id', 'title'],
    },
    annotations: UPDATES,
    scope: 'write',
  },
];

/** The columns a meeting search result shows. */
const MEETING_LISTING = {
  id: schema.meetings.id,
  title: schema.meetings.title,
  description: schema.meetings.description,
  startedAt: schema.meetings.startedAt,
  durationSec: schema.meetings.durationSec,
  folderId: schema.meetings.folderId,
};
/** Vectorize returns at most 50 matches when metadata is asked for. */
const VECTOR_TOP_K_MAX = 50;
/** get_action_items reads this many of the newest summarized meetings, and returns at most this many items. */
const ACTION_ITEM_MEETINGS = 200;
const ACTION_ITEMS_MAX = 200;

/**
 * Tools that call a model count against the same daily quotas as the web app
 * (an answer is a chat, a semantic search a search), so a connection can't
 * spend more than the user could from the browser. Fails closed, as there.
 * A call that fails gives its use back.
 */
async function withQuota<T>(env: Env, userId: string, scope: QuotaScope, run: () => Promise<T>): Promise<T> {
  const policy = userQuotaPolicy(scope, userId, env as unknown as Record<string, unknown>);
  const chargedAt = Date.now();
  const result = await consumeRateLimit(env.DB, policy, chargedAt);
  if (!result.allowed) {
    throw new UserFacingError('You’ve reached today’s limit for this. It resets at midnight UTC — contact support if you need more.', 429);
  }
  try {
    return await run();
  } catch (error) {
    await refundRateLimit(env.DB, policy, chargedAt);
    throw error;
  }
}

/** One more report from this connection, or a refusal once it has sent too many this hour. */
async function feedbackAllowed(env: Env, token: TokenRow): Promise<void> {
  const limited = await consumeRateLimit(env.DB, {
    key: `mcp-feedback:${token.id}`,
    limit: FEEDBACK_LIMITS.perConnectionPerHour,
    windowSec: 3600,
    failMode: 'closed',
  });
  if (!limited.allowed) {
    throw new UserFacingError(`This connection has sent too many reports. Try again in ${Math.ceil(limited.retryAfterSec / 60)} minutes.`);
  }
}

/** A text argument for report_feedback: trimmed, null when empty, refused when too long. */
function feedbackText(value: unknown, field: string, max: number): string | null {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new UserFacingError(`${field} must be text`);
  const text = stringArg(value);
  if (text.length > max) throw new UserFacingError(`${field} must be at most ${max} characters`);
  return text || null;
}

/** What report_feedback is about: one of the caller's saved prompts or items. The same "not found" for another user's. */
async function feedbackTarget(env: Env, db: Db, userId: string, args: Record<string, unknown>): Promise<{
  type: FeedbackTarget; id: string; label: string; version: number | null;
}> {
  const prompt = stringArg(args.prompt).replace(/^\//, '');
  const itemId = stringArg(args.item_id);
  if (Boolean(prompt) === Boolean(itemId)) throw new UserFacingError('name either prompt or item_id');
  if (prompt) {
    const saved = await savedPrompts.getBySlug(db, userId, prompt)
      ?? (await savedPrompts.list(db, userId)).find((p) => p.id === prompt || p.name.toLowerCase() === prompt.toLowerCase());
    if (!saved) throw new UserFacingError(`No saved prompt is called ${prompt}.`, 404);
    return { type: 'prompt', id: saved.id, label: saved.name, version: saved.updatedAt };
  }
  for (const kind of kindsToTry(itemId)) {
    if (kind === 'meeting') {
      const row = (await db.select({ title: schema.meetings.title }).from(schema.meetings)
        .where(and(eq(schema.meetings.id, itemId), eq(schema.meetings.userId, userId), isNull(schema.meetings.deletedAt), visibleMeeting()))
        .limit(1))[0];
      if (row) return { type: 'meeting', id: itemId, label: row.title || 'Recording', version: null };
    } else if (kind === 'dictation') {
      const row = await getDictation(env, db, userId, itemId, args);
      if (row) return { type: 'dictation', id: itemId, label: row.title || 'Dictation', version: null };
    } else {
      const row = (await db.select({ title: schema.captures.title, kind: schema.captures.kind }).from(schema.captures)
        .where(and(eq(schema.captures.id, itemId), eq(schema.captures.userId, userId), isNull(schema.captures.deletedAt)))
        .limit(1))[0];
      if (row) return { type: 'capture', id: itemId, label: row.title || row.kind, version: null };
    }
  }
  throw new UserFacingError('not found', 404);
}

/** One more message from this connection to the human, or a refusal once it has sent too many. */
async function humanMessageAllowed(env: Env, token: TokenRow): Promise<void> {
  const limited = await consumeRateLimit(env.DB, {
    key: `mcp-human:${token.id}`,
    limit: HUMAN_MESSAGES_PER_10_MIN,
    windowSec: 600,
    failMode: 'closed',
  });
  if (!limited.allowed) {
    throw new UserFacingError(`This connection has sent the person too many messages. Try again in ${Math.ceil(limited.retryAfterSec / 60)} minutes.`);
  }
}

async function callTool(env: Env, userId: string, name: string, args: Record<string, unknown>, token: TokenRow) {
  const db = drizzle(env.DB, { schema });
  switch (name) {
    case 'send_to_human': {
      const input = parseSend(args);
      // Nothing is kept for someone who never turned messages on.
      if (!(await macEnabled(db, userId))) return { status: 'not_enabled' };
      await assertRoom(db, userId);
      await humanMessageAllowed(env, token);
      const listening = await macListening(db, userId);
      await createMessage(db, { userId, mcpTokenId: token.id, source: token.name, kind: 'send', text: input.text, spoken: input.spoken, ttlMs: SEND_TTL_MS });
      return listening
        ? { status: 'sent' }
        : { status: 'queued', note: 'The person\'s Mac isn\'t listening right now. It shows the message if it comes back within 2 hours.' };
    }
    case 'ask_human': {
      const input = parseAsk(args);
      // Straight away, without waiting: nobody is there to answer.
      if (!(await macListening(db, userId))) return { status: 'mac_offline' };
      await assertRoom(db, userId);
      await humanMessageAllowed(env, token);
      const ttlMs = input.timeoutSec * 1000;
      const id = await createMessage(db, {
        userId,
        mcpTokenId: token.id,
        source: token.name,
        kind: 'ask',
        text: input.question,
        spoken: input.spoken,
        choices: input.choices,
        ttlMs,
      });
      return waitForAnswer(db, id, Date.now() + ttlMs);
    }
    case 'report_feedback': {
      const kind = args.kind;
      if (typeof kind !== 'string' || !(FEEDBACK_KINDS as readonly string[]).includes(kind)) {
        throw new UserFacingError(`kind must be one of ${FEEDBACK_KINDS.join(', ')}`);
      }
      const explanation = feedbackText(args.explanation, 'explanation', FEEDBACK_LIMITS.explanation);
      if (!explanation) throw new UserFacingError('explanation is required');
      const excerpt = feedbackText(args.excerpt, 'excerpt', FEEDBACK_LIMITS.excerpt);
      const target = await feedbackTarget(env, db, userId, args);
      // A rewrite of a whole prompt may be as long as a prompt; a fix to an item is a few words.
      const rewriteMax = target.type === 'prompt' ? FEEDBACK_LIMITS.rewrite : FEEDBACK_LIMITS.explanation;
      const suggestedRewrite = feedbackText(args.suggested_rewrite, 'suggested_rewrite', rewriteMax);
      // Counted once the report is known to be valid, as save_note counts its quota.
      await feedbackAllowed(env, token);
      // Stored as text and shown as text: never run, never read aloud.
      const result = await agentFeedback.record(db, {
        userId,
        mcpTokenId: token.id,
        source: token.name.slice(0, 80),
        kind: kind as FeedbackKind,
        targetType: target.type,
        targetId: target.id,
        targetLabel: target.label.slice(0, TITLE_MAX_CHARS),
        targetVersion: target.version,
        excerpt,
        explanation,
        suggestedRewrite,
      });
      if (result.status === 'recorded') {
        return { status: 'recorded', id: result.id, note: 'The user sees this in Eavesy and decides. Nothing has changed yet.' };
      }
      if (result.status === 'duplicate') return { status: 'duplicate', note: 'You already sent this report.' };
      return { status: 'full', note: 'There are enough open reports on this already. Don\'t send more until the user has looked at them.' };
    }
    case 'send_to_my_devices': {
      const body = typeof args.text === 'string' ? args.text : '';
      if (!body.trim()) throw new UserFacingError('text is required');
      const title = stringArg(args.title).replace(/\s+/g, ' ');
      if (title.length > DROP_TITLE_MAX_CHARS) throw new UserFacingError(`title must be at most ${DROP_TITLE_MAX_CHARS} characters`);
      const text = title ? `# ${title}\n\n${body}` : body;
      const tooLarge = `text too large: the limit is ${MAX_TEXT_BYTES / 1024 / 1024} MB`;
      // Checked before the quota, so an oversized call doesn't spend one.
      if (new TextEncoder().encode(text).byteLength > MAX_TEXT_BYTES) throw new UserFacingError(tooLarge);
      return withQuota(env, userId, 'drop', async () => {
        try {
          // Always the token owner's own inbox: no argument names a user or a device.
          const drop = await createTextDrop(db, { userId, text, deviceLabel: `${token.name.slice(0, 54)} (MCP)`, origin: null });
          return { id: drop.id, bytes: drop.bytes };
        } catch (error) {
          if (error instanceof DropTooLargeError) throw new UserFacingError(tooLarge);
          throw error;
        }
      });
    }
    case 'save_note': {
      const text = typeof args.text === 'string' ? args.text : '';
      if (!text.trim()) throw new UserFacingError('text is required');
      const bytes = new TextEncoder().encode(text);
      // Checked before the quota, so an oversized call doesn't spend one.
      if (bytes.byteLength > NOTE_MAX_BYTES) throw new UserFacingError(`text too large: the limit is ${NOTE_MAX_BYTES / 1024 / 1024} MB`);
      const title = titleArg(args.title) || noteTitle(text);
      const { project } = await projectArg(db, userId, args.project);
      return withQuota(env, userId, 'capture', async () => {
        const id = pid('cap');
        const r2Key = captureKey({ userId, captureId: id, ext: 'md' });
        const createdAt = Date.now();
        await env.AUDIO_BUCKET.put(r2Key, bytes, { httpMetadata: { contentType: 'text/markdown' } });
        try {
          // No device and no Mac-side id, so every signed-in Mac pulls it as a note from the web.
          await capturesRepo.create(db, {
            id,
            userId,
            kind: 'note',
            captureMode: 'note',
            source: 'web',
            title,
            r2Key,
            contentType: 'text/markdown',
            bytes: bytes.byteLength,
            transcript: text,
            transcriptStatus: 'complete',
            folderId: project?.id ?? null,
            createdAt,
          });
        } catch (error) {
          await env.AUDIO_BUCKET.delete(r2Key).catch(() => undefined);
          throw error;
        }
        // The user's Macs fetch it now.
        await publishSync(userId, null);
        await emitWebhookEvent(env, userId, 'capture.created', webhookItem({ id, kind: 'note', title, createdAt }), createdAt);
        return { id, kind: 'note', title, project: project?.name ?? null, created_at: iso(createdAt) };
      });
    }
    case 'update_action_item': {
      const meetingId = stringArg(args.meeting_id);
      if (!meetingId) throw new UserFacingError('meeting_id is required');
      const index = typeof args.index === 'number' ? args.index : Number.NaN;
      if (!Number.isInteger(index) || index < 0) throw new UserFacingError('index must be a whole number from 0');
      if (typeof args.completed !== 'boolean') throw new UserFacingError('completed must be true or false');
      const row = (
        await db
          .select({ id: schema.summaries.id, actionItemsJson: schema.summaries.actionItemsJson })
          .from(schema.summaries)
          .innerJoin(schema.meetings, eq(schema.meetings.id, schema.summaries.meetingId))
          .where(
            and(
              eq(schema.summaries.meetingId, meetingId),
              eq(schema.meetings.userId, userId),
              isNull(schema.meetings.deletedAt),
              visibleMeeting(),
            ),
          )
          .limit(1)
      )[0];
      if (!row) throw new UserFacingError('no recording with a summary has that id', 404);
      const items = parseJsonArray(row.actionItemsJson);
      const item = items[index];
      if (!isRecord(item)) throw new UserFacingError(`that recording has no action item ${index}`, 404);
      const expected = stringArg(args.text);
      if (expected && stringArg(item.text) !== expected) {
        throw new UserFacingError(`action item ${index} reads "${stringArg(item.text)}" now. Read the list again before changing it.`, 409);
      }
      const updated = { ...item, completed: args.completed };
      const [result] = parseActionItems(JSON.stringify([updated]));
      // Already so: nothing to write, and the brief isn't marked as edited by the user.
      if ((item.completed === true) === args.completed) return { meeting_id: meetingId, ...result, index };
      const next = items.map((entry, i) => (i === index ? updated : entry));
      // Only over the list just read, so an edit made in between is never written over.
      const written = await db
        .update(schema.summaries)
        .set({ actionItemsJson: JSON.stringify(next), userEditedAt: Date.now() })
        .where(and(eq(schema.summaries.id, row.id), eq(schema.summaries.actionItemsJson, row.actionItemsJson)))
        .returning({ id: schema.summaries.id });
      if (!written.length) throw new UserFacingError('the action items changed while updating. Read the list again and retry.', 409);
      return { meeting_id: meetingId, ...result, index };
    }
    case 'set_project': {
      const id = stringArg(args.id);
      if (!id) throw new UserFacingError('id is required');
      if (args.project !== null && !stringArg(args.project)) throw new UserFacingError('project must be a project name, or null to take it out of one');
      const { project } = args.project === null ? { project: undefined } : await projectArg(db, userId, args.project);
      const folderId = project?.id ?? null;
      const now = Date.now();
      for (const kind of kindsToTry(id)) {
        if (kind === 'meeting') {
          const moved = await db
            .update(schema.meetings)
            .set({ folderId, updatedAt: now })
            .where(and(eq(schema.meetings.id, id), eq(schema.meetings.userId, userId), isNull(schema.meetings.deletedAt), visibleMeeting()))
            .returning({ id: schema.meetings.id });
          if (!moved.length) continue;
          // The cleaned transcript names the project, as after a move in the web app.
          refreshAgentTranscriptLater(id, userId, { embed: false });
          return { id, kind: 'meeting', project: project?.name ?? null };
        }
        if (kind === 'capture') {
          const moved = await db
            .update(schema.captures)
            .set({ folderId, updatedAt: now })
            .where(and(eq(schema.captures.id, id), eq(schema.captures.userId, userId), isNull(schema.captures.deletedAt)))
            .returning({ kind: schema.captures.kind });
          if (moved[0]) return { id, kind: moved[0].kind, project: project?.name ?? null };
          continue;
        }
        if (await getDictation(env, db, userId, id, args)) throw new UserFacingError('dictations have no project');
      }
      throw new UserFacingError('not found', 404);
    }
    case 'rename': {
      const id = stringArg(args.id);
      if (!id) throw new UserFacingError('id is required');
      const title = titleArg(args.title);
      if (!title) throw new UserFacingError('title is required');
      const now = Date.now();
      for (const kind of kindsToTry(id)) {
        if (kind === 'meeting') {
          const renamed = await db
            .update(schema.meetings)
            .set({ title, updatedAt: now })
            .where(and(eq(schema.meetings.id, id), eq(schema.meetings.userId, userId), isNull(schema.meetings.deletedAt), visibleMeeting()))
            .returning({ id: schema.meetings.id });
          if (!renamed.length) continue;
          // The cleaned transcript names the title, as after a rename in the web app.
          refreshAgentTranscriptLater(id, userId, { embed: false });
          return { id, kind: 'meeting', title };
        } else if (kind === 'dictation') {
          const renamed = await db
            .update(schema.dictations)
            .set({ title })
            .where(and(eq(schema.dictations.id, id), eq(schema.dictations.userId, userId), isNull(schema.dictations.deletedAt)))
            .returning({ id: schema.dictations.id });
          if (renamed.length) return { id, kind: 'dictation', title };
        } else {
          const renamed = await db
            .update(schema.captures)
            .set({ title, updatedAt: now })
            .where(and(eq(schema.captures.id, id), eq(schema.captures.userId, userId), isNull(schema.captures.deletedAt)))
            .returning({ kind: schema.captures.kind });
          if (renamed[0]) return { id, kind: renamed[0].kind, title };
        }
      }
      throw new UserFacingError('not found', 404);
    }
    case 'search_library':
    case 'ask_library': {
      const question = stringArg(name === 'ask_library' ? args.question : args.query);
      if (question.length < 3 || question.length > 1000) throw new UserFacingError('Question must be between 3 and 1000 characters');
      if (name === 'ask_library' && !creditsConfigured(env)) throw new UserFacingError('Library answers are not enabled');
      return withQuota<unknown>(env, userId, name === 'ask_library' ? 'chat' : 'search', () => {
        const opts = { ai: createAiRunner(env, 'mcp-library'), vectorize: env.VECTORIZE };
        return name === 'ask_library' ? askLibrary(db, userId, question, opts) : librarySources(db, userId, question, opts);
      });
    }
    case 'search': {
      const query = stringArg(args.query);
      if (!query) return { items: [] };
      if (query.length > 1000) throw new UserFacingError('query must be at most 1000 characters');
      const filter = await itemFilter(db, userId, args);
      const limit = clampLimit(args.limit);
      // Capture-only searches must run without a Workers AI / Vectorize call or search quota charge
      // (`test/workers/mcp.test.ts`); default all-kind or meeting/dictation searches still merge capture vectors.
      const byMeaning = filter.kinds.includes('meeting') || filter.kinds.includes('dictation');
      const semantic = byMeaning ? await semanticMatches(env, userId, query, Math.min(limit * 3, VECTOR_TOP_K_MAX)) : [];
      const excerpts = await vectorExcerpts(db, userId, semantic);
      const [meetings, dictations, captures] = await Promise.all([
        filter.kinds.includes('meeting') ? meetingHits(db, userId, query, limit, filter, semantic, excerpts) : [],
        filter.kinds.includes('dictation') && !filter.project ? dictationHits(db, userId, query, limit, filter, semantic, excerpts) : [],
        captureKinds(filter).length ? captureHits(db, userId, query, limit, filter, semantic, excerpts) : [],
      ]);
      const hits: ScoredItem[] = [
        ...meetings.map(({ meeting, score, excerpt }) => ({ ...meetingItem(meeting, filter.projects, excerpt), score })),
        ...dictations,
        ...captures,
      ];
      return {
        items: hits
          .sort((a, b) => b.score - a.score || b.created_at.localeCompare(a.created_at))
          .slice(0, limit),
      };
    }
    case 'recent': {
      const filter = await itemFilter(db, userId, args);
      const limit = clampLimit(args.limit);
      const [meetings, dictations, captures] = await Promise.all([
        filter.kinds.includes('meeting')
          ? db
              .select(MEETING_LISTING)
              .from(schema.meetings)
              .where(meetingScope(userId, filter))
              .orderBy(desc(schema.meetings.startedAt))
              .limit(limit)
          : [],
        filter.kinds.includes('dictation') && !filter.project
          ? db
              .select(DICTATION_LISTING)
              .from(schema.dictations)
              .where(dictationScope(userId, filter))
              .orderBy(desc(schema.dictations.createdAt))
              .limit(limit)
          : [],
        captureKinds(filter).length
          ? db
              .select(CAPTURE_LISTING)
              .from(schema.captures)
              .where(captureScope(userId, filter))
              .orderBy(desc(schema.captures.createdAt))
              .limit(limit)
          : [],
      ]);
      const items: ItemListing[] = [
        ...meetings.map((m) => meetingItem(m, filter.projects, m.description)),
        ...dictations.map((d) => dictationItem(d, excerptOf(d.cleanedText ?? d.transcript))),
        ...captures.map((c) => captureItem(c, filter.projects, c.text)),
      ];
      return { items: items.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit) };
    }
    case 'get': {
      const id = stringArg(args.id);
      if (!id) throw new UserFacingError('id is required');
      // Ids carry their kind as a prefix; anything else is tried as each kind in turn.
      const lookups = id.startsWith('cap_')
        ? [getCapture]
        : id.startsWith('dict_')
          ? [getDictation]
          : [getMeeting, getDictation, getCapture];
      for (const lookup of lookups) {
        const found = await lookup(env, db, userId, id, args);
        if (found) return found;
      }
      throw new UserFacingError('not found', 404);
    }
    case 'search_meetings': {
      const query = stringArg(args.query);
      if (!query) return [];
      const limit = clampLimit(args.limit);
      const filter: ItemFilter = { kinds: ['meeting'], projects: [] };
      const semantic = await semanticMatches(env, userId, query, Math.min(limit * 3, VECTOR_TOP_K_MAX));
      const hits = await meetingHits(db, userId, query, limit, filter, semantic, await vectorExcerpts(db, userId, semantic));
      return hits.map(({ meeting: m, score, excerpt }) => ({
        id: m.id,
        title: m.title,
        description: m.description,
        excerpt,
        score,
        started_at: new Date(m.startedAt).toISOString(),
        duration_sec: m.durationSec,
        url: meetingUrl(m.id),
      }));
    }
    case 'get_meeting': {
      const id = stringArg(args.id);
      if (!id) throw new UserFacingError('id is required');
      const meeting = await getMeeting(env, db, userId, id, args);
      if (!meeting) throw new UserFacingError('not found', 404);
      const { kind: _kind, ...rest } = meeting;
      return rest;
    }
    case 'recent_meetings': {
      const limit = clampLimit(args.limit);
      const { projects, project } = await projectArg(db, userId, args.project);
      const rows = await db
        .select(MEETING_LISTING)
        .from(schema.meetings)
        .where(meetingScope(userId, { kinds: ['meeting'], projects, project }))
        .orderBy(desc(schema.meetings.startedAt))
        .limit(limit);
      return rows.map((m) => ({
        id: m.id,
        title: m.title,
        project: projects.find((p) => p.id === m.folderId)?.name ?? null,
        started_at: new Date(m.startedAt).toISOString(),
        duration_sec: m.durationSec,
      }));
    }
    case 'list_projects': {
      // The user's own projects, then the ones their team shares.
      const projects = await projectsRepo.listForUser(db, userId);
      return projects.map((project) => ({
        name: project.name,
        about: project.about,
        terms: project.vocabulary,
        people: project.people,
        recordings: project.recordingCount,
        ...(project.shared ? { shared_with_team: true } : {}),
      }));
    }
    case 'search_dictations': {
      const query = stringArg(args.query);
      if (!query) return [];
      const q = containsPattern(query);
      const limit = clampLimit(args.limit);
      const rows = await db
        .select({
          id: schema.dictations.id,
          transcript: schema.dictations.transcript,
          cleanedText: schema.dictations.cleanedText,
          createdAt: schema.dictations.createdAt,
        })
        .from(schema.dictations)
        .where(
          and(
            eq(schema.dictations.userId, userId),
            isNull(schema.dictations.deletedAt),
            or(contains(schema.dictations.transcript, q), contains(schema.dictations.title, q)),
          ),
        )
        .orderBy(desc(schema.dictations.createdAt))
        .limit(limit);
      return rows.map((d) => ({
        id: d.id,
        transcript: d.transcript,
        cleaned: d.cleanedText,
        created_at: new Date(d.createdAt).toISOString(),
      }));
    }
    case 'get_action_items': {
      const status = args.status === 'completed' || args.status === 'all' ? args.status : 'open';
      const owner = stringArg(args.owner);
      const rows = await db
        .select({
          actionItemsJson: schema.summaries.actionItemsJson,
          meetingId: schema.meetings.id,
          meetingTitle: schema.meetings.title,
        })
        .from(schema.summaries)
        .innerJoin(schema.meetings, eq(schema.meetings.id, schema.summaries.meetingId))
        .where(and(eq(schema.meetings.userId, userId), isNull(schema.meetings.deletedAt), visibleMeeting()))
        .orderBy(desc(schema.meetings.startedAt))
        .limit(ACTION_ITEM_MEETINGS);
      const out: ActionItemResult[] = [];
      for (const row of rows) {
        for (const a of parseActionItems(row.actionItemsJson)) {
          if (status === 'open' && a.completed) continue;
          if (status === 'completed' && !a.completed) continue;
          if (owner && a.owner !== owner) continue;
          out.push({
            index: a.index,
            text: a.text,
            owner: a.owner,
            due: a.due,
            completed: a.completed,
            meeting_id: row.meetingId,
            meeting_title: row.meetingTitle,
          });
          if (out.length >= ACTION_ITEMS_MAX) return out;
        }
      }
      return out;
    }
    case 'get_account_info': {
      const user = (
        await db
          .select({ email: schema.users.email, displayName: schema.users.displayName })
          .from(schema.users)
          .where(eq(schema.users.id, userId))
          .limit(1)
      )[0];
      // An OAuth connection lasts as long as its refresh token; its access token is renewed well before.
      const connectionExpiresAt = token.clientId ? token.refreshExpiresAt : mcpTokenExpiresAt(token);
      const [membership, teamContext] = await Promise.all([teamsRepo.membershipOf(db, userId), teamsRepo.contextFor(db, userId)]);
      return {
        email: user?.email ?? null,
        name: user?.displayName ?? null,
        // The company or team the user records for, with what it does and the terms to spell its way.
        team: membership
          ? { name: membership.name, role: membership.role, about: teamContext?.about ?? null, terms: teamContext?.vocabulary ?? [] }
          : null,
        connection: {
          name: token.name,
          access: parseMcpScopes(token.scopesJson),
          kind: token.clientId ? 'oauth' : 'token',
          created_at: new Date(token.createdAt).toISOString(),
          expires_at: connectionExpiresAt ? new Date(connectionExpiresAt).toISOString() : null,
        },
      };
    }
    case 'sign_out': {
      // Revoking the row ends the access token and, for OAuth, its refresh token too.
      await db
        .update(schema.mcpTokens)
        .set({ revokedAt: Date.now() })
        .where(and(eq(schema.mcpTokens.id, token.id), eq(schema.mcpTokens.userId, userId), isNull(schema.mcpTokens.revokedAt)));
      return {
        status: 'signed_out',
        note: 'This connection no longer works. To use Eavesy again, connect it again from this app or from Eavesy settings.',
      };
    }
    default:
      throw new UserFacingError(`unknown tool: ${name}`);
  }
}

type Db = DrizzleD1Database<typeof schema>;

/** A tool result that also carries other MCP content, such as an image. */
class ToolOutput {
  constructor(
    readonly value: Record<string, unknown>,
    readonly attachments: { type: 'image'; data: string; mimeType: string }[],
  ) {}
}

interface Project {
  id: string;
  name: string;
}

/** What search and recent were asked to cover. */
interface ItemFilter {
  kinds: ItemKind[];
  /** All the user's projects, to name an item's. */
  projects: Project[];
  /** Set when the call asked for one project. */
  project?: Project;
  since?: number;
  until?: number;
}

interface ItemListing {
  id: string;
  kind: ItemKind;
  title: string;
  excerpt: string | null;
  project: string | null;
  created_at: string;
  duration_sec: number | null;
  url: string | null;
  capture_mode?: string;
  app_name?: string | null;
  window_title?: string | null;
  page_url?: string | null;
}

interface ScoredItem extends ItemListing {
  score: number;
}

interface VectorMatch {
  sourceType: string;
  sourceId: string;
  vectorId: string;
  score: number;
}

type MeetingRow = Pick<typeof schema.meetings.$inferSelect, 'id' | 'title' | 'description' | 'startedAt' | 'durationSec' | 'folderId'>;
type DictationRow = Pick<typeof schema.dictations.$inferSelect, 'id' | 'title' | 'transcript' | 'cleanedText' | 'durationSec' | 'createdAt'>;
type CaptureRow = Pick<
  typeof schema.captures.$inferSelect,
  'id' | 'kind' | 'captureMode' | 'title' | 'durationSec' | 'folderId' | 'createdAt' | 'appName' | 'windowTitle' | 'pageUrl'
> & {
  text: string | null;
};

const DICTATION_LISTING = {
  id: schema.dictations.id,
  title: schema.dictations.title,
  transcript: schema.dictations.transcript,
  cleanedText: schema.dictations.cleanedText,
  durationSec: schema.dictations.durationSec,
  createdAt: schema.dictations.createdAt,
};

const CAPTURE_COLUMNS = {
  id: schema.captures.id,
  kind: schema.captures.kind,
  captureMode: schema.captures.captureMode,
  title: schema.captures.title,
  durationSec: schema.captures.durationSec,
  folderId: schema.captures.folderId,
  createdAt: schema.captures.createdAt,
  appName: schema.captures.appName,
  windowTitle: schema.captures.windowTitle,
  pageUrl: schema.captures.pageUrl,
};
/** A note or context capture's text can run long, so a listing reads only an excerpt. */
const CAPTURE_LISTING = {
  ...CAPTURE_COLUMNS,
  text: sql<string | null>`coalesce(nullif(trim(${schema.captures.userNote}), ''), nullif(trim(${schema.captures.selectedText}), ''), nullif(trim(${schema.captures.transcript}), ''), substr(${schema.captures.contextMd}, 1, ${EXCERPT_CHARS * 2}))`,
};

async function projectArg(db: Db, userId: string, value: unknown): Promise<{ projects: Project[]; project?: Project }> {
  // Own projects first, so a name shared with a team project picks the user's own.
  const projects = (await projectsRepo.listForUser(db, userId)).map(({ id, name }) => ({ id, name }));
  const name = stringArg(value);
  if (!name) return { projects };
  const project = projects.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!project) throw new UserFacingError(`no project named "${name}"`);
  return { projects, project };
}

async function itemFilter(db: Db, userId: string, args: Record<string, unknown>): Promise<ItemFilter> {
  const kinds = kindsArg(args.kinds);
  const since = timeArg(args.since, 'since', false);
  const until = timeArg(args.until, 'until', true);
  if (since !== undefined && until !== undefined && since > until) throw new UserFacingError('since must be before until');
  return { kinds, since, until, ...(await projectArg(db, userId, args.project)) };
}

/** Every kind when none is named. One kind on its own, not in a list, is fine too. */
function kindsArg(value: unknown): ItemKind[] {
  if (value === undefined || value === null) return [...ITEM_KINDS];
  const named: unknown[] = Array.isArray(value) ? value : [value];
  const unknownKind = named.find((kind) => !(ITEM_KINDS as readonly unknown[]).includes(kind));
  if (unknownKind !== undefined) throw new UserFacingError(`unknown kind "${String(unknownKind)}": use ${ITEM_KINDS.join(', ')}`);
  return named.length ? ITEM_KINDS.filter((kind) => named.includes(kind)) : [...ITEM_KINDS];
}

/** An ISO 8601 date or time as epoch ms. A bare date as `until` runs to the end of that UTC day. */
function timeArg(value: unknown, name: string, endOfDay: boolean): number | undefined {
  const text = stringArg(value);
  if (!text) return undefined;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new UserFacingError(`${name} must be an ISO 8601 date or time, like 2026-10-01 or 2026-10-01T09:00:00Z`);
  return endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(text) ? ms + 86_400_000 - 1 : ms;
}

function inRange(column: SQLiteColumn, filter: ItemFilter): SQL | undefined {
  return and(
    filter.since === undefined ? undefined : gte(column, filter.since),
    filter.until === undefined ? undefined : lte(column, filter.until),
  );
}

function meetingScope(userId: string, filter: ItemFilter): SQL | undefined {
  return and(
    eq(schema.meetings.userId, userId),
    isNull(schema.meetings.deletedAt),
    visibleMeeting(),
    filter.project ? eq(schema.meetings.folderId, filter.project.id) : undefined,
    inRange(schema.meetings.startedAt, filter),
  );
}

function dictationScope(userId: string, filter: ItemFilter): SQL | undefined {
  return and(eq(schema.dictations.userId, userId), isNull(schema.dictations.deletedAt), inRange(schema.dictations.createdAt, filter));
}

function captureKinds(filter: ItemFilter): CaptureKind[] {
  return CAPTURE_KINDS.filter((kind) => filter.kinds.includes(kind));
}

function captureScope(userId: string, filter: ItemFilter): SQL | undefined {
  return and(
    eq(schema.captures.userId, userId),
    isNull(schema.captures.deletedAt),
    inArray(schema.captures.kind, captureKinds(filter)),
    filter.project ? eq(schema.captures.folderId, filter.project.id) : undefined,
    inRange(schema.captures.createdAt, filter),
  );
}

const meetingUrl = (id: string) => `https://eavesy.com/app/meetings/${id}`;
const iso = (ms: number) => new Date(ms).toISOString();
const projectName = (projects: Project[], folderId: string | null) => projects.find((p) => p.id === folderId)?.name ?? null;

function meetingItem(m: MeetingRow, projects: Project[], excerpt: string | null): ItemListing {
  return {
    id: m.id,
    kind: 'meeting',
    title: m.title,
    excerpt: excerptOf(excerpt),
    project: projectName(projects, m.folderId),
    created_at: iso(m.startedAt),
    duration_sec: m.durationSec,
    url: meetingUrl(m.id),
  };
}

function dictationItem(d: DictationRow, excerpt: string | null): ItemListing {
  return {
    id: d.id,
    kind: 'dictation',
    title: d.title,
    excerpt: excerptOf(excerpt),
    project: null,
    created_at: iso(d.createdAt),
    duration_sec: d.durationSec,
    url: null,
  };
}

function captureItem(c: CaptureRow, projects: Project[], excerpt: string | null): ItemListing {
  return {
    id: c.id,
    kind: c.kind,
    title: c.title,
    excerpt: excerptOf(excerpt),
    project: projectName(projects, c.folderId),
    created_at: iso(c.createdAt),
    duration_sec: c.durationSec,
    url: c.kind === 'note' && c.captureMode !== 'context_snapshot' ? null : `https://eavesy.com/app/captures/${c.id}`,
    capture_mode: c.captureMode,
    ...(c.appName ? { app_name: c.appName } : {}),
    ...(c.windowTitle ? { window_title: c.windowTitle } : {}),
    ...(c.pageUrl ? { page_url: c.pageUrl } : {}),
  };
}

/** Whitespace folded, cut to EXCERPT_CHARS. */
function excerptOf(text: string | null | undefined): string | null {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  return flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS - 1)}…` : flat;
}

/** The part of `text` around the first place `query` appears, or its start. */
function snippet(text: string, query: string): string {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  return at > 80 ? `…${text.slice(at - 80)}` : text;
}

/** The query matched by meaning across recordings and dictations. Counts against the search quota. */
async function semanticMatches(env: Env, userId: string, query: string, topK: number): Promise<VectorMatch[]> {
  const result = await withQuota(env, userId, 'search', async () => {
    const queryVector = (await embedTexts(createAiRunner(env, 'mcp-search'), [query]))[0];
    return env.VECTORIZE.query(queryVector, { topK, filter: { userId }, returnMetadata: 'all' });
  });
  return result.matches.flatMap((match) => {
    const metadata = asMetadata(match.metadata);
    return metadata.sourceType && metadata.sourceId
      ? [{ sourceType: metadata.sourceType, sourceId: metadata.sourceId, vectorId: String(match.id), score: match.score }]
      : [];
  });
}

/** The stored text of each matched chunk, by vector id. */
async function vectorExcerpts(db: Db, userId: string, matches: VectorMatch[]): Promise<Map<string, string | null>> {
  if (!matches.length) return new Map();
  const rows = await db
    .select({ id: schema.embeddings.id, contentExcerpt: schema.embeddings.contentExcerpt })
    .from(schema.embeddings)
    .where(and(eq(schema.embeddings.userId, userId), inArray(schema.embeddings.id, matches.map((match) => match.vectorId))));
  return new Map(rows.map((row) => [row.id, row.contentExcerpt]));
}

/** Each source's best-scoring match of one type. */
function bestBySource(matches: VectorMatch[], sourceType: string): Map<string, VectorMatch> {
  const best = new Map<string, VectorMatch>();
  for (const match of matches) {
    if (match.sourceType !== sourceType) continue;
    const prior = best.get(match.sourceId);
    if (!prior || match.score > prior.score) best.set(match.sourceId, match);
  }
  return best;
}

/** Recordings whose title or text has the query (score 1), merged with those that match by meaning. */
async function meetingHits(
  db: Db,
  userId: string,
  query: string,
  limit: number,
  filter: ItemFilter,
  semantic: VectorMatch[],
  excerpts: Map<string, string | null>,
): Promise<{ meeting: MeetingRow; score: number; excerpt: string | null }[]> {
  const q = containsPattern(query);
  const best = bestBySource(semantic, 'meeting');
  const [titleRows, semanticRows] = await Promise.all([
    db
      .select(MEETING_LISTING)
      .from(schema.meetings)
      .where(
        and(
          meetingScope(userId, filter),
          or(
            contains(schema.meetings.title, q),
            contains(schema.meetings.description, q),
            contains(schema.meetings.summaryOverrideMd, q),
            contains(schema.meetings.transcriptOverrideMd, q),
          ),
        ),
      )
      .orderBy(desc(schema.meetings.startedAt))
      .limit(limit),
    best.size
      ? db
          .select(MEETING_LISTING)
          .from(schema.meetings)
          .where(and(meetingScope(userId, filter), inArray(schema.meetings.id, [...best.keys()])))
      : Promise.resolve([]),
  ]);
  const merged = new Map(titleRows.map((meeting) => [meeting.id, { meeting, score: 1, excerpt: meeting.description }]));
  for (const meeting of semanticRows) {
    const match = best.get(meeting.id);
    if (!match) continue;
    const prior = merged.get(meeting.id);
    if (!prior || match.score > prior.score) {
      merged.set(meeting.id, { meeting, score: match.score, excerpt: excerpts.get(match.vectorId) ?? meeting.description });
    }
  }
  return [...merged.values()]
    .sort((a, b) => b.score - a.score || b.meeting.startedAt - a.meeting.startedAt)
    .slice(0, limit);
}

async function dictationHits(
  db: Db,
  userId: string,
  query: string,
  limit: number,
  filter: ItemFilter,
  semantic: VectorMatch[],
  excerpts: Map<string, string | null>,
): Promise<ScoredItem[]> {
  const q = containsPattern(query);
  const best = bestBySource(semantic, 'dictation');
  const [wordRows, semanticRows] = await Promise.all([
    db
      .select(DICTATION_LISTING)
      .from(schema.dictations)
      .where(
        and(
          dictationScope(userId, filter),
          or(contains(schema.dictations.title, q), contains(schema.dictations.transcript, q), contains(schema.dictations.cleanedText, q)),
        ),
      )
      .orderBy(desc(schema.dictations.createdAt))
      .limit(limit),
    best.size
      ? db
          .select(DICTATION_LISTING)
          .from(schema.dictations)
          .where(and(dictationScope(userId, filter), inArray(schema.dictations.id, [...best.keys()])))
      : Promise.resolve([]),
  ]);
  const byWord = new Set(wordRows.map((d) => d.id));
  return [
    ...wordRows.map((d) => ({ ...dictationItem(d, snippet(d.cleanedText ?? d.transcript, query)), score: 1 })),
    ...semanticRows.flatMap((d) => {
      const match = best.get(d.id);
      if (!match || byWord.has(d.id)) return [];
      return [{ ...dictationItem(d, excerpts.get(match.vectorId) ?? d.cleanedText ?? d.transcript), score: match.score }];
    }),
  ];
}

/** Notes and captures whose title, context metadata, or text has the query, merged with semantic matches. */
async function captureHits(
  db: Db,
  userId: string,
  query: string,
  limit: number,
  filter: ItemFilter,
  semantic: VectorMatch[],
  excerpts: Map<string, string | null>,
): Promise<ScoredItem[]> {
  const q = containsPattern(query);
  const text = sql<string>`coalesce(${schema.captures.userNote}, ${schema.captures.selectedText}, ${schema.captures.transcript}, '')`;
  const best = bestBySource(semantic, 'capture');
  const [wordRows, semanticRows] = await Promise.all([
    db
      .select({
        ...CAPTURE_COLUMNS,
        // From a little before the first match. instr is 0 when only metadata matched, which starts at the top.
        text: sql<string | null>`coalesce(nullif(trim(${schema.captures.userNote}), ''), nullif(trim(${schema.captures.selectedText}), ''), substr(${schema.captures.transcript}, max(1, instr(lower(${schema.captures.transcript}), lower(${query})) - 80), ${EXCERPT_CHARS * 2}), substr(${text}, 1, ${EXCERPT_CHARS * 2}))`,
      })
      .from(schema.captures)
      .where(
        and(
          captureScope(userId, filter),
          or(
            contains(schema.captures.title, q),
            contains(schema.captures.transcript, q),
            contains(schema.captures.appName, q),
            contains(schema.captures.windowTitle, q),
            contains(schema.captures.pageUrl, q),
            contains(schema.captures.userNote, q),
            contains(schema.captures.selectedText, q),
          ),
        ),
      )
      .orderBy(desc(schema.captures.createdAt))
      .limit(limit),
    best.size
      ? db
          .select(CAPTURE_LISTING)
          .from(schema.captures)
          .where(and(captureScope(userId, filter), inArray(schema.captures.id, [...best.keys()])))
      : Promise.resolve([]),
  ]);
  const byWord = new Set(wordRows.map((c) => c.id));
  return [
    ...wordRows.map((c) => ({ ...captureItem(c, filter.projects, c.text), score: 1 })),
    ...semanticRows.flatMap((c) => {
      const match = best.get(c.id);
      if (!match || byWord.has(c.id)) return [];
      return [{ ...captureItem(c, filter.projects, excerpts.get(match.vectorId) ?? c.text), score: match.score }];
    }),
  ];
}

async function folderName(db: Db, userId: string, folderId: string | null): Promise<string | null> {
  if (!folderId) return null;
  const row = (
    await db
      .select({ name: schema.folders.name })
      .from(schema.folders)
      .where(eq(schema.folders.id, folderId))
      .limit(1)
  )[0];
  // Their own project or their team's: whichever it is, only if they can still use it.
  return row && (await projectsRepo.canUseProject(db, userId, folderId)) ? row.name : null;
}

async function getMeeting(_env: Env, db: Db, userId: string, id: string, args: Record<string, unknown>) {
  const m = (
    await db
      .select()
      .from(schema.meetings)
      .where(and(eq(schema.meetings.id, id), eq(schema.meetings.userId, userId), isNull(schema.meetings.deletedAt), visibleMeeting()))
      .limit(1)
  )[0];
  if (!m) return null;
  const [summary, segments, notes, project] = await Promise.all([
    db.select().from(schema.summaries).where(eq(schema.summaries.meetingId, id)).limit(1).then((rows) => rows[0]),
    db
      .select()
      .from(schema.transcriptSegments)
      .where(eq(schema.transcriptSegments.meetingId, id))
      .orderBy(schema.transcriptSegments.startMs),
    db
      .select({ contentMd: schema.userNotes.contentMd })
      .from(schema.userNotes)
      .where(eq(schema.userNotes.meetingId, id))
      .limit(1)
      .then((rows) => rows[0]?.contentMd),
    folderName(db, userId, m.folderId),
  ]);
  const names = parseSpeakerNames(m.speakerNamesJson);
  return {
    kind: 'meeting' as const,
    id: m.id,
    title: m.title,
    description: m.description,
    started_at: iso(m.startedAt),
    duration_sec: m.durationSec,
    summary: m.summaryOverrideMd ?? (summary
      ? {
          tldr: summary.tldr,
          decisions: JSON.parse(summary.decisionsJson),
          action_items: JSON.parse(summary.actionItemsJson),
          follow_ups: JSON.parse(summary.followUpsJson),
          open_questions: JSON.parse(summary.openQuestionsJson),
          topics: JSON.parse(summary.topicsJson),
          mentions: JSON.parse(summary.mentionsJson),
        }
      : null),
    /** What the user wrote about the recording themselves. */
    notes: notes?.trim() ? notes : null,
    project,
    transcript_kind: m.transcriptKind ?? null,
    transcript:
      m.transcriptOverrideMd ??
      (args.transcript_format !== 'raw' && m.agentTranscriptMd ? m.agentTranscriptMd : null) ??
      segments
        .map((s) => `[${clock(s.startMs)}] ${s.speakerId ? speakerName(s.speakerId, names) : 'Speaker'}: ${s.text}`)
        .join('\n'),
    url: meetingUrl(m.id),
  };
}

async function getDictation(_env: Env, db: Db, userId: string, id: string, _args: Record<string, unknown>) {
  const d = (
    await db
      .select()
      .from(schema.dictations)
      .where(and(eq(schema.dictations.id, id), eq(schema.dictations.userId, userId), isNull(schema.dictations.deletedAt)))
      .limit(1)
  )[0];
  if (!d) return null;
  return {
    kind: 'dictation' as const,
    id: d.id,
    title: d.title,
    text: d.cleanedText ?? d.transcript,
    transcript: d.transcript,
    cleaned: d.cleanedText,
    target_app: d.targetApp,
    created_at: iso(d.createdAt),
    duration_sec: d.durationSec,
  };
}

async function getCapture(env: Env, db: Db, userId: string, id: string, args: Record<string, unknown>) {
  const c = (
    await db
      .select()
      .from(schema.captures)
      .where(and(eq(schema.captures.id, id), eq(schema.captures.userId, userId), isNull(schema.captures.deletedAt)))
      .limit(1)
  )[0];
  if (!c) return null;
  let text = c.transcript;
  // Notes uploaded before their text was kept on the row are read from R2.
  if (text === null && c.kind === 'note') {
    const object = await env.AUDIO_BUCKET.get(c.r2Key);
    text = object ? await object.text() : null;
  }
  const attach =
    args.include_images !== false &&
    c.kind === 'image' &&
    c.bytes <= IMAGE_ATTACH_MAX_BYTES &&
    ATTACHABLE_IMAGE_TYPES.includes(c.contentType);
  const image = attach ? await env.AUDIO_BUCKET.get(c.r2Key) : null;
  const { excerpt: _excerpt, ...listing } = captureItem({ ...c, text: null }, [], null);
  const value = {
    ...listing,
    project: await folderName(db, userId, c.folderId),
    capture_mode: c.captureMode,
    source: c.source,
    content_type: c.contentType,
    bytes: c.bytes,
    width: c.width,
    height: c.height,
    /** A note's Markdown, text read from a screenshot or image, or a video or audio transcript. */
    text,
    text_status: c.transcriptStatus,
    app_name: c.appName,
    bundle_id: c.bundleId,
    window_title: c.windowTitle,
    page_url: c.pageUrl,
    user_note: c.userNote,
    selected_text: c.selectedText,
    ax_text: c.axText,
    context_md: c.contextMd,
    image_attached: image !== null,
  };
  if (!image) return value;
  return new ToolOutput(value, [{ type: 'image', data: base64(new Uint8Array(await image.arrayBuffer())), mimeType: c.contentType }]);
}

/** Which kinds an id may be, by its prefix. An id without a known prefix may be any. */
function kindsToTry(id: string): ('meeting' | 'dictation' | 'capture')[] {
  if (id.startsWith('cap_')) return ['capture'];
  if (id.startsWith('dict_')) return ['dictation'];
  return ['meeting', 'dictation', 'capture'];
}

/** A title with its whitespace folded. One that is too long is refused, not cut. */
function titleArg(value: unknown): string {
  const title = stringArg(value).replace(/\s+/g, ' ');
  if (title.length > TITLE_MAX_CHARS) throw new UserFacingError(`title must be at most ${TITLE_MAX_CHARS} characters`);
  return title;
}

/** A note's first line, without Markdown heading marks, as its title. */
function noteTitle(text: string): string {
  const line = text.split('\n').map((part) => part.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim()).find(Boolean);
  if (!line) return 'Note';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

function parseJsonArray(json: string): unknown[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

interface ActionItemResult {
  /** Its place in the recording's list, which update_action_item takes. */
  index: number;
  text: string;
  owner?: string;
  due?: string;
  completed: boolean;
  meeting_id: string;
  meeting_title: string;
}

function parseActionItems(json: string): { index: number; text: string; owner?: string; due?: string; completed: boolean }[] {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  // The index counts every entry, as the stored list does, even one that isn't an item.
  return value.flatMap((item: unknown, index) => (isRecord(item) ? [{ index, item }] : [])).map(({ index, item }) => ({
    index,
    text: typeof item.text === 'string' ? item.text : '',
    owner: typeof item.owner === 'string' ? item.owner : undefined,
    due: typeof item.due === 'string' ? item.due : undefined,
    completed: item.completed === true,
  }));
}

function asMetadata(value: unknown): { sourceType?: string; sourceId?: string } {
  if (typeof value !== 'object' || value === null) return {};
  const record = value as Record<string, unknown>;
  return {
    sourceType: typeof record.sourceType === 'string' ? record.sourceType : undefined,
    sourceId: typeof record.sourceId === 'string' ? record.sourceId : undefined,
  };
}
