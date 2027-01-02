import { drizzle } from 'drizzle-orm/d1';
import { and, eq, isNull } from 'drizzle-orm';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import * as schema from '../../../web/src/db/schema';
import type { McpScope } from '../../../web/src/server/mcp-scopes';
import { AgentInboxError } from '../../../web/src/server/agent-inbox';
import { reportError } from '../../../web/src/server/observability';
import {
  WebhookInputError,
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  getWebhookEndpoint,
  listWebhookEndpoints,
  testWebhookEndpoint,
  updateWebhookEndpoint,
} from '../../../web/src/server/webhooks';
import { LIST_MAX as TASKS_PAGE_MAX, taskOverview } from '../../../web/src/server/agent-tasks';
import { hookName, hookOutput, isHookApp, isHookEvent, type Seen } from '../../../cli/src/agent-hook-text';
import { UserFacingError } from './errors';
import { fileResponse, LOG_PAGE_MAX, readFile, VaultError } from '../../../web/src/server/vault';
import { ACTION_ITEMS_MAX, ITEMS_LIMIT_MAX } from './limits';

export interface ApiEnv {
  DB: D1Database;
  AUDIO_BUCKET: R2Bucket;
}

/** What a REST call runs with: the token's account and access, and the MCP tools to do the work. */
export interface ApiContext {
  env: ApiEnv;
  userId: string;
  /** The API key (or MCP connection) making the call. */
  tokenId: string;
  scopes: McpScope[];
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
}

interface ApiRequest {
  ctx: ApiContext;
  params: Record<string, string>;
  query: URLSearchParams;
  body: () => Promise<Record<string, unknown>>;
  /** The body as a form, which a shell script can write safely. */
  form: () => Promise<URLSearchParams>;
}

interface ApiRoute {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Path after /v1, with `{name}` for a parameter, as in the OpenAPI document. */
  path: string;
  scope: McpScope;
  handle(req: ApiRequest): Promise<Response | unknown>;
}

export const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-max-age': '86400',
};

export function apiJson(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS_HEADERS, ...headers },
  });
}

const CODES: Record<number, string> = {
  400: 'invalid_request',
  401: 'unauthorized',
  403: 'insufficient_scope',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  413: 'too_large',
  429: 'rate_limited',
  500: 'internal_error',
};

export function apiError(status: number, message: string, headers: Record<string, string> = {}) {
  return apiJson({ error: { code: CODES[status] ?? 'error', message } }, status, headers);
}

/** `kinds=meeting,note` or `kinds=meeting&kinds=note`. */
function listParam(query: URLSearchParams, name: string): string[] | undefined {
  const values = query.getAll(name).flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean);
  return values.length ? values : undefined;
}

/** The filters `recent` and `search` share, from the query string. */
function itemFilters(query: URLSearchParams): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const kinds = listParam(query, 'kinds');
  if (kinds) args.kinds = kinds;
  for (const name of ['project', 'since', 'until', 'recording_type']) {
    const value = query.get(name);
    if (value !== null) args[name] = value;
  }
  // These routes have always cut a limit above the cap down to it, so they still do.
  const limit = parseLimit(query);
  if (limit !== undefined) args.limit = Math.min(limit, ITEMS_LIMIT_MAX);
  return args;
}

/** The `limit` query parameter: a whole number from 1 up, and no more than `max` when one is given. */
function parseLimit(query: URLSearchParams, max?: number): number | undefined {
  const raw = query.get('limit');
  if (raw === null) return undefined;
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (value < 1 || (max !== undefined && value > max)) {
    throw new UserFacingError(max === undefined ? 'limit must be a whole number, 1 or more' : `limit must be a whole number from 1 to ${max}`);
  }
  return value;
}

/** As rename's own limit. */
const TITLE_MAX_CHARS = 200;

/** The text parameters a tool takes, by their names in the query string. */
function textParams(query: URLSearchParams, names: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(names).flatMap(([from, to]) => (query.get(from) ? [[to, query.get(from)]] : [])));
}

function notFound(): never {
  throw new UserFacingError('not found', 404);
}

export const API_ROUTES: ApiRoute[] = [
  { method: 'GET', path: '/me', scope: 'read', handle: ({ ctx }) => ctx.call('get_account_info', {}) },
  { method: 'GET', path: '/projects', scope: 'read', handle: ({ ctx }) => ctx.call('list_projects', {}) },
  { method: 'POST', path: '/projects', scope: 'write', handle: async ({ ctx, body }) => apiJson(await ctx.call('create_project', await body()), 201) },
  { method: 'POST', path: '/projects/share', scope: 'write', handle: async ({ ctx, body }) => ctx.call('share_project', await body()) },
  { method: 'GET', path: '/items', scope: 'read', handle: ({ ctx, query }) => ctx.call('recent', itemFilters(query)) },
  {
    method: 'GET',
    path: '/search',
    scope: 'read',
    handle: ({ ctx, query }) => {
      const q = query.get('q')?.trim();
      if (!q) throw new UserFacingError('q is required');
      const timezone = query.get('timezone');
      return ctx.call('search', { ...itemFilters(query), query: q, ...(timezone ? { timezone } : {}) });
    },
  },
  {
    method: 'GET',
    path: '/items/{id}',
    scope: 'read',
    handle: ({ ctx, params, query }) => ctx.call('get', { id: params.id, transcript_format: query.get('transcript_format') ?? undefined }),
  },
  {
    method: 'GET',
    path: '/items/{id}/file',
    scope: 'read',
    handle: async ({ ctx, params }) => {
      if (!params.id.startsWith('cap_')) notFound();
      const db = drizzle(ctx.env.DB, { schema });
      const capture = (
        await db
          .select({ r2Key: schema.captures.r2Key, contentType: schema.captures.contentType })
          .from(schema.captures)
          .where(and(eq(schema.captures.id, params.id), eq(schema.captures.userId, ctx.userId), isNull(schema.captures.deletedAt)))
          .limit(1)
      )[0];
      const object = capture ? await ctx.env.AUDIO_BUCKET.get(capture.r2Key) : null;
      if (!capture || !object) notFound();
      return new Response(object.body as unknown as ReadableStream, {
        headers: {
          'content-type': capture.contentType,
          'content-length': String(object.size),
          'cache-control': 'private, no-store',
          ...CORS_HEADERS,
        },
      });
    },
  },
  {
    method: 'PATCH',
    path: '/items/{id}',
    scope: 'write',
    handle: async ({ ctx, params, body }) => {
      const input = await body();
      if (input.title === undefined && !('project' in input)) throw new UserFacingError('nothing to change: send title, project or both');
      // Checked up front, and the project set first: it is the change that can be refused for the item
      // itself (a dictation has none), so a refused request changes nothing.
      if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > TITLE_MAX_CHARS)) {
        throw new UserFacingError(`title must be text of 1 to ${TITLE_MAX_CHARS} characters`);
      }
      let result: Record<string, unknown> = {};
      if ('project' in input) result = { ...result, ...(await ctx.call('set_project', { id: params.id, project: input.project, agent: input.agent })) as object };
      if (input.title !== undefined) result = { ...result, ...(await ctx.call('rename', { id: params.id, title: input.title, agent: input.agent })) as object };
      return result;
    },
  },
  {
    method: 'POST',
    path: '/notes',
    scope: 'write',
    handle: async ({ ctx, body }) => apiJson(await ctx.call('save_note', await body()), 201),
  },
  {
    method: 'PATCH',
    path: '/notes/{id}',
    scope: 'write',
    handle: async ({ ctx, params, body }) => {
      const input = await body();
      return ctx.call('update_note', { id: params.id, text: input.text, mode: input.mode, if_updated_at: input.if_updated_at, request_id: input.request_id, agent: input.agent });
    },
  },
  {
    method: 'POST',
    path: '/notes/{id}/files',
    scope: 'write',
    handle: async ({ ctx, params, body }) => apiJson(await ctx.call('attach_file', { ...(await body()), note_id: params.id }), 201),
  },
  {
    method: 'GET',
    path: '/files/{id}',
    scope: 'read',
    handle: async ({ ctx, params }) => {
      const { file } = await readFile(drizzle(ctx.env.DB, { schema }), ctx.userId, params.id);
      const response = await fileResponse(ctx.env.AUDIO_BUCKET, file);
      if (!response) notFound();
      for (const [name, value] of Object.entries(CORS_HEADERS)) response.headers.set(name, value);
      return response;
    },
  },
  {
    method: 'GET',
    path: '/vault',
    scope: 'read',
    handle: ({ ctx, query }) => ctx.call('open_vault', textParams(query, { project: 'project', q: 'query' })),
  },
  {
    method: 'GET',
    path: '/vault/log',
    scope: 'read',
    handle: ({ ctx, query }) =>
      ctx.call('vault_log', {
        ...textParams(query, { project: 'project', note_id: 'note_id', agent: 'agent', since: 'since', before: 'before' }),
        limit: parseLimit(query, LOG_PAGE_MAX),
        version: query.get('version') === null ? undefined : Number(query.get('version')),
      }),
  },
  {
    method: 'POST',
    path: '/vault/log',
    scope: 'write',
    handle: async ({ ctx, body }) => apiJson(await ctx.call('log_work', await body()), 201),
  },
  {
    method: 'POST',
    path: '/agents/check-in',
    scope: 'write',
    handle: async ({ ctx, body }) => ctx.call('check_in', await body()),
  },
  {
    // For a computer without Node: the script from connect.sh prints the second line as it is, then sends the
    // first back as read_to. Nothing is read until it has been printed.
    method: 'POST',
    path: '/agents/hook',
    scope: 'write',
    handle: async ({ ctx, form }) => {
      const sent = await form();
      const [app, event, readTo] = [sent.get('app'), sent.get('event'), sent.get('read_to')];
      if (!isHookApp(app) || !isHookEvent(event)) throw new UserFacingError('app must be claude or codex, and event SessionStart or UserPromptSubmit');
      if (readTo !== null && !/^\d{1,15}$/.test(readTo)) throw new UserFacingError('read_to must be a message id');
      const folder = sent.get('folder') || undefined;
      const seen = (await ctx.call('check_in', {
        agent: hookName(app, folder),
        computer: sent.get('computer') || undefined,
        workspace: (sent.get('workspace') || folder)?.slice(0, 200),
        read_to: Number(readTo ?? 0),
      })) as Seen;
      const { out, last } = readTo === null ? hookOutput(seen, event) : { out: '', last: 0 };
      return new Response(`${last}\n${out}\n`, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...CORS_HEADERS } });
    },
  },
  {
    method: 'POST',
    path: '/agents/messages',
    scope: 'write',
    handle: async ({ ctx, body }) => apiJson(await ctx.call('message_agents', await body()), 201),
  },
  // Tickets are what agents know as shared tasks (docs/shared-tasks.md).
  {
    method: 'GET',
    path: '/tickets',
    scope: 'read',
    handle: async ({ ctx, query }) => {
      return ctx.call('find_tickets', {
        ...textParams(query, { kind: 'kind', status: 'status', query: 'query', project: 'project', for_agent: 'for_agent', link_system: 'link_system', link_key: 'link_key' }),
        limit: parseLimit(query, TASKS_PAGE_MAX),
      });
    },
  },
  {
    method: 'POST',
    path: '/tickets',
    scope: 'write',
    handle: async ({ ctx, body }) => {
      const ticket = (await ctx.call('open_ticket', await body())) as { existing?: true };
      return apiJson(ticket, ticket.existing ? 200 : 201);
    },
  },
  {
    method: 'GET',
    path: '/tickets/overview',
    scope: 'read',
    handle: ({ ctx }) => taskOverview(drizzle(ctx.env.DB, { schema }), ctx.userId),
  },
  {
    method: 'GET',
    path: '/tickets/{id}',
    scope: 'read',
    handle: ({ ctx, params, query }) =>
      ctx.call('get_ticket', { id: params.id, ...Object.fromEntries(['after', 'before', 'wait_sec'].flatMap((name) => (query.get(name) ? [[name, Number(query.get(name))]] : []))) }),
  },
  {
    method: 'POST',
    path: '/tickets/{id}/comments',
    scope: 'write',
    handle: async ({ ctx, params, body }) => apiJson(await ctx.call('update_ticket', { ...(await body()), id: params.id, action: 'note' }), 201),
  },
  {
    method: 'POST',
    path: '/tickets/{id}/claim',
    scope: 'write',
    handle: async ({ ctx, params, body }) => ctx.call('claim_ticket', { ...(await body()), id: params.id }),
  },
  {
    method: 'POST',
    path: '/tickets/{id}/updates',
    scope: 'write',
    handle: async ({ ctx, params, body }) => ctx.call('update_ticket', { ...(await body()), id: params.id }),
  },
  {
    method: 'GET',
    path: '/action-items',
    scope: 'read',
    handle: async ({ ctx, query }) => {
      const param = (name: string) => query.get(name) ?? undefined;
      const limit = parseLimit(query, ACTION_ITEMS_MAX);
      const result = (await ctx.call('get_action_items', {
        status: param('status'),
        owner: param('owner'),
        project: param('project'),
        meeting_id: param('meeting_id'),
        since: param('since'),
        // The API has always returned every item it found, up to the cap.
        limit: limit ?? ACTION_ITEMS_MAX,
      })) as { items: unknown[]; truncated: boolean };
      return { action_items: result.items, truncated: result.truncated };
    },
  },
  {
    method: 'PATCH',
    path: '/meetings/{id}/action-items/{index}',
    scope: 'write',
    handle: async ({ ctx, params, body }) => {
      const index = /^\d+$/.test(params.index) ? Number(params.index) : Number.NaN;
      return ctx.call('update_action_item', { ...(await body()), meeting_id: params.id, index });
    },
  },
  {
    method: 'GET',
    path: '/webhooks',
    scope: 'read',
    handle: async ({ ctx }) => ({ webhooks: await listWebhookEndpoints(drizzle(ctx.env.DB, { schema }), ctx.userId) }),
  },
  {
    method: 'POST',
    path: '/webhooks',
    scope: 'write',
    handle: async ({ ctx, body }) =>
      apiJson(await createWebhookEndpoint(drizzle(ctx.env.DB, { schema }), ctx.userId, await body(), ctx.tokenId), 201),
  },
  {
    method: 'GET',
    path: '/webhooks/{id}',
    scope: 'read',
    handle: async ({ ctx, params }) => (await getWebhookEndpoint(drizzle(ctx.env.DB, { schema }), ctx.userId, params.id)) ?? notFound(),
  },
  {
    method: 'PATCH',
    path: '/webhooks/{id}',
    scope: 'write',
    handle: async ({ ctx, params, body }) =>
      (await updateWebhookEndpoint(drizzle(ctx.env.DB, { schema }), ctx.userId, params.id, await body(), ctx.tokenId)) ?? notFound(),
  },
  {
    method: 'DELETE',
    path: '/webhooks/{id}',
    scope: 'write',
    handle: async ({ ctx, params }) => {
      if (!(await deleteWebhookEndpoint(drizzle(ctx.env.DB, { schema }), ctx.userId, params.id))) notFound();
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    },
  },
  {
    method: 'POST',
    path: '/webhooks/{id}/test',
    scope: 'write',
    handle: async ({ ctx, params }) => (await testWebhookEndpoint(drizzle(ctx.env.DB, { schema }), ctx.userId, params.id)) ?? notFound(),
  },
];

function match(route: ApiRoute, segments: string[]): Record<string, string> | null {
  const parts = route.path.split('/').filter(Boolean);
  if (parts.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const name = /^\{(\w+)\}$/.exec(parts[i])?.[1];
    if (name) params[name] = segments[i];
    else if (parts[i] !== segments[i]) return null;
  }
  return params;
}

/** Answers one authenticated call under /v1. `segments` is the path after /v1. */
export async function routeApi(request: Request, ctx: ApiContext, segments: string[]): Promise<Response> {
  let decoded: string[];
  try {
    decoded = segments.map(decodeURIComponent);
  } catch {
    return apiError(400, 'the path is not valid');
  }
  const matches = API_ROUTES.flatMap((route) => {
    const params = match(route, decoded);
    return params ? [{ route, params }] : [];
  });
  if (!matches.length) return apiError(404, 'no such endpoint; see /v1/openapi.json');
  const found = matches.find(({ route }) => route.method === request.method);
  if (!found) {
    return apiError(405, `use ${matches.map(({ route }) => route.method).join(', ')}`, {
      allow: matches.map(({ route }) => route.method).join(', '),
    });
  }
  const { route, params } = found;
  if (!ctx.scopes.includes(route.scope)) {
    return apiError(403, `this needs ${route.scope} access, and this key doesn't have it. Make a key with write access in Eavesy settings.`);
  }
  const body = async () => {
    const parsed: unknown = await request.json().catch(() => undefined);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new UserFacingError('the body must be a JSON object');
    return parsed as Record<string, unknown>;
  };
  try {
    const result = await route.handle({ ctx, params, query: new URL(request.url).searchParams, body, form: async () => new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer())) });
    return result instanceof Response ? result : apiJson(result);
  } catch (error) {
    if (error instanceof UserFacingError || error instanceof VaultError) return apiError(error.status, error.message);
    if (error instanceof WebhookInputError || error instanceof AgentInboxError) return apiError(400, error.message);
    reportError('REST API call failed', error, { route: `${route.method} ${route.path}` });
    return apiError(500, 'The request failed. Please try again.');
  }
}
