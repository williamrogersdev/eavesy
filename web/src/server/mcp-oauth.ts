/**
 * OAuth 2.1 for the hosted MCP server, per the MCP authorization spec: public
 * clients only (PKCE S256, no secrets), which either register themselves or
 * publish a client ID metadata document, one-time codes, short-lived access
 * tokens with rotating refresh tokens.
 *
 * The MCP Worker serves the metadata, `/register`, `/authorize` and `/token`;
 * the web app serves the consent screen (it has the Clerk session) and mints
 * the code. Both use this module, so it only has relative imports.
 *
 * An OAuth grant is an `mcp_tokens` row with a `client_id`: settings lists it
 * as a connection, and revoking it kills both its access and refresh token.
 */

import { and, eq, exists, gt, gte, inArray, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { alias } from 'drizzle-orm/sqlite-core';
import { pid } from '../db/ids';
import * as schema from '../db/schema';
import { type McpScope, MCP_SCOPES, parseMcpScopes } from './mcp-scopes';
import { MCP_TOKEN_TTL_MS } from './mcp-token-policy';
import { sha256Hex } from '../lib/sha256';

type Db = DrizzleD1Database<typeof schema>;

export const OAUTH_CODE_TTL_MS = 60 * 1_000;
export const OAUTH_ACCESS_TOKEN_TTL_MS = 60 * 60 * 1_000;
export const OAUTH_REFRESH_TOKEN_TTL_MS = MCP_TOKEN_TTL_MS;
/** How long after a rotation the spent refresh token may still be the app's own retry. */
const REFRESH_RETRY_MS = 60 * 1_000;
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME = 100;
/** An app known by its document keeps this many computers signed in for one user; the one used longest ago makes room. */
export const DOCUMENT_CLIENT_CONNECTIONS_MAX = 10;

export interface OAuthError {
  error: string;
  error_description?: string;
}

function oauthError(error: string, description?: string): OAuthError {
  return description ? { error, error_description: description } : { error };
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

export { sha256Hex };

/** `BASE64URL(SHA256(verifier))`, the PKCE S256 challenge. */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  let binary = '';
  for (const b of digest) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
export const isLoopbackHost = (hostname: string): boolean => LOOPBACK_HOSTS.has(hostname);
const BLOCKED_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:']);

/**
 * Redirect URIs a client may register: `https:` anywhere, `http:` only on
 * loopback (RFC 8252 §7.3), or a native app's private-use scheme
 * (`cursor://…`). Never a fragment, and never a scheme that runs code.
 */
export function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2_000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || value.includes('#')) return false;
  if (url.protocol === 'https:') return Boolean(url.hostname);
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !BLOCKED_SCHEMES.has(url.protocol);
}

/** Exact match, except that loopback redirects may use any port (RFC 8252 §7.3). */
export function redirectUriMatches(registered: string, given: string): boolean {
  if (registered === given) return true;
  try {
    const a = new URL(registered);
    const b = new URL(given);
    if (a.protocol !== 'http:' || b.protocol !== 'http:' || !LOOPBACK_HOSTS.has(a.hostname)) return false;
    a.port = '';
    b.port = '';
    return a.href === b.href;
  } catch {
    return false;
  }
}

/** The `scope` parameter. Missing means read; anything unknown is an error. */
export function parseScopeParam(scope: string | null | undefined): McpScope[] | null {
  const requested = (scope ?? '').split(/\s+/).filter(Boolean);
  if (!requested.length) return ['read'];
  if (requested.some((entry) => !(MCP_SCOPES as readonly string[]).includes(entry))) return null;
  if (requested.every(entry => entry === 'workspace')) return ['workspace'];
  return MCP_SCOPES.filter((entry) => entry === 'read' || requested.includes(entry));
}

/** `uri` with `params` added to its query string. */
export function withQuery(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.href;
}

// --- Dynamic client registration (RFC 7591) --------------------------------

export interface RegisteredClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  client_id_issued_at: number;
  token_endpoint_auth_method: 'none';
  grant_types: string[];
  response_types: string[];
}

export async function registerClient(db: Db, body: unknown, now = Date.now()): Promise<RegisteredClient | OAuthError> {
  if (typeof body !== 'object' || body === null) return oauthError('invalid_client_metadata', 'body must be a JSON object');
  const record = body as Record<string, unknown>;
  const uris = record.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > MAX_REDIRECT_URIS) {
    return oauthError('invalid_redirect_uri', `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs`);
  }
  if (!uris.every(isAllowedRedirectUri)) {
    return oauthError('invalid_redirect_uri', 'redirect URIs must be https, http on loopback, or an app scheme');
  }
  const grantTypes = record.grant_types ?? ['authorization_code', 'refresh_token'];
  if (!Array.isArray(grantTypes) || grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
    return oauthError('invalid_client_metadata', 'only authorization_code and refresh_token grants are supported');
  }
  const responseTypes = record.response_types ?? ['code'];
  if (!Array.isArray(responseTypes) || responseTypes.some((r) => r !== 'code')) {
    return oauthError('invalid_client_metadata', 'only the code response type is supported');
  }
  const rawName = typeof record.client_name === 'string' ? record.client_name.trim() : '';
  const name = (rawName || 'MCP client').slice(0, MAX_CLIENT_NAME);
  const id = `mcpc_${randomHex(16)}`;
  await db.insert(schema.oauthClients).values({
    id,
    name,
    redirectUrisJson: JSON.stringify(uris),
    createdAt: now,
  });
  return {
    client_id: id,
    client_name: name,
    redirect_uris: uris,
    client_id_issued_at: Math.floor(now / 1000),
    // Every client is public: a secret it asked for would be one we never check.
    token_endpoint_auth_method: 'none',
    grant_types: grantTypes as string[],
    response_types: ['code'],
  };
}

// --- Client ID metadata documents ------------------------------------------

const CLIENT_DOCUMENT_TTL_MS = 24 * 60 * 60 * 1_000;
const CLIENT_DOCUMENT_MAX_BYTES = 16 * 1_024;
const CLIENT_DOCUMENT_TIMEOUT_MS = 5_000;

/**
 * A client id that is the URL of the client's own metadata document
 * (draft-ietf-oauth-client-id-metadata-document): https, a real host name,
 * a path, and nothing a fetch could be steered with.
 */
export function isClientDocumentUrl(clientId: string): boolean {
  if (!clientId.startsWith('https://') || clientId.length > 2_000) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  // `href` differs when the URL had dot segments, a default port or odd casing.
  if (url.href !== clientId || url.pathname === '/' || url.hash || url.username || url.password) return false;
  const host = url.hostname;
  if (!host.includes('.') || host.startsWith('[') || /^[\d.]+$/.test(host)) return false;
  return !/(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host);
}

interface ClientRow {
  id: string;
  name: string;
  redirectUrisJson: string;
  createdAt: number;
}

/** The document at `clientId`, checked. Null when it can't be fetched or doesn't hold up. */
async function fetchClientDocument(clientId: string): Promise<{ name: string; redirectUris: string[] } | null> {
  try {
    const response = await fetch(clientId, {
      headers: { accept: 'application/json' },
      // Not 'error': the Workers runtime only takes 'follow' or 'manual', and
      // throws on anything else. A redirect comes back as a 3xx and is refused below.
      redirect: 'manual',
      signal: AbortSignal.timeout(CLIENT_DOCUMENT_TIMEOUT_MS),
    });
    if (response.status !== 200 || !response.body) {
      console.error('[mcp-oauth] client document not served', new URL(clientId).hostname, response.status);
      return null;
    }
    if (Number(response.headers.get('content-length') ?? 0) > CLIENT_DOCUMENT_MAX_BYTES) return null;
    // Stop reading at the cap, so a host can't make us buffer whatever it likes.
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > CLIENT_DOCUMENT_MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const doc: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof doc !== 'object' || doc === null) return null;
    const record = doc as Record<string, unknown>;
    // The document must name itself, or any page that returns JSON could pass for a client.
    if (record.client_id !== clientId) return null;
    // Every client is public: one that says it has a secret is asking for something we don't do.
    const method = record.token_endpoint_auth_method;
    if ((method !== undefined && method !== 'none') || record.client_secret !== undefined) return null;
    const uris = record.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > MAX_REDIRECT_URIS || !uris.every(isAllowedRedirectUri)) return null;
    const rawName = typeof record.client_name === 'string' ? record.client_name.trim() : '';
    return { name: (rawName || new URL(clientId).hostname).slice(0, MAX_CLIENT_NAME), redirectUris: uris };
  } catch (error) {
    console.error('[mcp-oauth] client document fetch failed', new URL(clientId).hostname, error instanceof Error ? error.message : String(error));
    return null;
  }
}

/** Documents that just failed to load, per isolate, so a bad `client_id` isn't fetched on every request. */
const failedDocuments = new Map<string, number>();
const FAILED_DOCUMENT_RETRY_MS = 5 * 60 * 1_000;
const FAILED_DOCUMENTS_MAX = 500;
/** How long a copy that can't be refreshed is still trusted. */
const CLIENT_DOCUMENT_MAX_STALE_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * The client behind a `client_id`: a registered one, or one that publishes its
 * own metadata document. A document is kept for a day. A copy that can't be
 * refreshed is used for up to a week, so a client's outage doesn't sign its
 * users out, and a failed fetch isn't tried again for five minutes.
 *
 * Only the authorization request passes `fetchDocument`: that is where a
 * client first shows up, and a code can only be exchanged by a client that
 * was stored then.
 */
export async function resolveClient(
  db: Db,
  clientId: string,
  options: { fetchDocument?: boolean; now?: number } = {},
): Promise<ClientRow | undefined> {
  if (!clientId) return undefined;
  const now = options.now ?? Date.now();
  const stored = (await db.select().from(schema.oauthClients).where(eq(schema.oauthClients.id, clientId)).limit(1))[0];
  if (!isClientDocumentUrl(clientId)) return stored;
  const age = stored ? now - stored.createdAt : Infinity;
  if (stored && age < CLIENT_DOCUMENT_TTL_MS) return stored;
  const usable = stored && age < CLIENT_DOCUMENT_MAX_STALE_MS ? stored : undefined;
  if (!options.fetchDocument || now - (failedDocuments.get(clientId) ?? -Infinity) < FAILED_DOCUMENT_RETRY_MS) return usable;
  const doc = await fetchClientDocument(clientId);
  if (!doc) {
    if (failedDocuments.size >= FAILED_DOCUMENTS_MAX) failedDocuments.clear();
    failedDocuments.set(clientId, now);
    return usable;
  }
  failedDocuments.delete(clientId);
  const row = { id: clientId, name: doc.name, redirectUrisJson: JSON.stringify(doc.redirectUris), createdAt: now };
  await db
    .insert(schema.oauthClients)
    .values(row)
    .onConflictDoUpdate({ target: schema.oauthClients.id, set: { name: row.name, redirectUrisJson: row.redirectUrisJson, createdAt: now } });
  return row;
}

/** For tests: forget which documents failed to load. */
export function forgetFailedClientDocuments(): void {
  failedDocuments.clear();
}

// --- Authorization request -------------------------------------------------

export interface AuthorizationParams {
  client_id?: string | null;
  redirect_uri?: string | null;
  response_type?: string | null;
  code_challenge?: string | null;
  code_challenge_method?: string | null;
  scope?: string | null;
  state?: string | null;
}

export type ValidatedAuthorization =
  | {
      ok: true;
      clientId: string;
      clientName: string;
      /** The host that published the client's metadata document. Unset for a registered client, whose name is only what it told us. */
      clientHost?: string;
      redirectUri: string;
      codeChallenge: string;
      scopes: McpScope[];
      state?: string;
    }
  /** The client or redirect URI can't be trusted: show the error, never redirect. */
  | { ok: false; redirect: false; error: OAuthError }
  /** The redirect URI is trusted: send the error back to the client. */
  | { ok: false; redirect: true; redirectTo: string; error: OAuthError };

export function authorizationParams(search: URLSearchParams): AuthorizationParams {
  const keys = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'scope', 'state'] as const;
  return Object.fromEntries(keys.map((key) => [key, search.get(key)]));
}

export async function validateAuthorization(db: Db, params: AuthorizationParams): Promise<ValidatedAuthorization> {
  const client = await resolveClient(db, params.client_id ?? '', { fetchDocument: true });
  if (!client) return { ok: false, redirect: false, error: oauthError('invalid_client', 'unknown client_id') };

  const registered = parseStringArray(client.redirectUrisJson);
  const given = params.redirect_uri ?? '';
  const redirectUri = given
    ? registered.some((uri) => redirectUriMatches(uri, given)) ? given : null
    : registered.length === 1 ? registered[0] : null;
  if (!redirectUri) {
    return { ok: false, redirect: false, error: oauthError('invalid_request', 'redirect_uri is not registered for this client') };
  }

  const state = params.state ?? undefined;
  const fail = (error: OAuthError): ValidatedAuthorization => ({
    ok: false,
    redirect: true,
    redirectTo: withQuery(redirectUri, { ...error, state }),
    error,
  });
  if (params.response_type !== 'code') return fail(oauthError('unsupported_response_type', 'response_type must be code'));
  const challenge = params.code_challenge ?? '';
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return fail(oauthError('invalid_request', 'a PKCE code_challenge is required'));
  if (params.code_challenge_method !== 'S256') return fail(oauthError('invalid_request', 'code_challenge_method must be S256'));
  const scopes = parseScopeParam(params.scope);
  if (!scopes) return fail(oauthError('invalid_scope', `supported scopes: ${MCP_SCOPES.join(' ')}`));

  return {
    ok: true,
    clientId: client.id,
    clientName: client.name,
    clientHost: isClientDocumentUrl(client.id) ? new URL(client.id).hostname : undefined,
    redirectUri,
    codeChallenge: challenge,
    scopes,
    state,
  };
}

/**
 * The user approved: mint a one-time code for the scopes they granted (never
 * more than the client asked for) and return where to send the browser.
 */
export async function approveAuthorization(
  db: Db,
  args: { request: Extract<ValidatedAuthorization, { ok: true }>; userId: string; scopes: McpScope[]; issuer: string; agentMode?: string },
  now = Date.now(),
): Promise<string> {
  // The owner can restrict a full read/write request to the workspace subset.
  // Never substitute library access for a missing or mismatched workspace grant.
  const requested = args.request.scopes;
  const granted = args.scopes.includes('workspace')
    ? (requested.includes('workspace') || requested.includes('write') ? ['workspace'] : [])
    : requested.filter(scope => args.scopes.includes(scope));
  if (!granted.length || (!granted.includes('workspace') && !granted.includes('read'))) {
    return denyAuthorization(args.request, args.issuer);
  }
  const code = `oc_${randomHex(32)}`;
  await db.insert(schema.oauthCodes).values({
    codeHash: await sha256Hex(code),
    clientId: args.request.clientId,
    userId: args.userId,
    redirectUri: args.request.redirectUri,
    codeChallenge: args.request.codeChallenge,
    scopesJson: JSON.stringify(granted),
    agentMode: granted.includes('workspace') || args.agentMode === 'manual' ? 'manual'
      : args.agentMode === 'remember' && granted.includes('write') ? 'remember' : 'recall',
    createdAt: now,
    expiresAt: now + OAUTH_CODE_TTL_MS,
  });
  return withQuery(args.request.redirectUri, { code, state: args.request.state, iss: args.issuer });
}

export function denyAuthorization(request: Extract<ValidatedAuthorization, { ok: true }>, issuer: string): string {
  return withQuery(request.redirectUri, {
    error: 'access_denied',
    error_description: 'the user denied access',
    state: request.state,
    iss: issuer,
  });
}

// --- Token endpoint --------------------------------------------------------

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/**
 * A refresh token is `rt_<family>.<random>`. The family is a secret its connection keeps through every
 * rotation, so a token that was already used still shows which connection it belonged to (`refresh`).
 * Null for a token made before they had one.
 */
function refreshFamily(refreshToken: string): string | null {
  return /^rt_([0-9a-f]{64})\.[0-9a-f]{64}$/.exec(refreshToken)?.[1] ?? null;
}

/** What `refresh_hash` holds: the family's hash, then the token's own. */
async function refreshTokenHash(refreshToken: string): Promise<string> {
  const family = refreshFamily(refreshToken);
  const own = await sha256Hex(refreshToken);
  return family ? `${await sha256Hex(family)}.${own}` : own;
}

function newTokens(now: number, family: string = randomHex(32)) {
  return {
    accessToken: `nt_${randomHex(32)}`,
    refreshToken: `rt_${family}.${randomHex(32)}`,
    expiresAt: now + OAUTH_ACCESS_TOKEN_TTL_MS,
    refreshExpiresAt: now + OAUTH_REFRESH_TOKEN_TTL_MS,
  };
}

function tokenResponse(tokens: ReturnType<typeof newTokens>, scopes: McpScope[]): TokenResponse {
  return {
    access_token: tokens.accessToken,
    token_type: 'Bearer',
    expires_in: Math.floor(OAUTH_ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: tokens.refreshToken,
    scope: scopes.join(' '),
  };
}

export async function exchangeToken(db: Db, form: URLSearchParams, now = Date.now()): Promise<TokenResponse | OAuthError> {
  const grantType = form.get('grant_type');
  if (grantType === 'authorization_code') return await exchangeCode(db, form, now);
  if (grantType === 'refresh_token') return await refresh(db, form, now);
  return oauthError('unsupported_grant_type');
}

async function exchangeCode(db: Db, form: URLSearchParams, now: number): Promise<TokenResponse | OAuthError> {
  const code = form.get('code') ?? '';
  const verifier = form.get('code_verifier') ?? '';
  const clientId = form.get('client_id') ?? '';
  if (!code || !clientId) return oauthError('invalid_request', 'code and client_id are required');
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError('invalid_grant', 'a valid code_verifier is required');

  // Spend the code first, in one statement, so it can only ever be used once.
  const used = await db
    .update(schema.oauthCodes)
    .set({ usedAt: now })
    .where(
      and(
        eq(schema.oauthCodes.codeHash, await sha256Hex(code)),
        isNull(schema.oauthCodes.usedAt),
        gt(schema.oauthCodes.expiresAt, now),
      ),
    )
    .returning();
  const row = used[0];
  if (!row) return oauthError('invalid_grant', 'the code is invalid, expired or already used');
  if (row.clientId !== clientId) return oauthError('invalid_grant', 'the code was issued to another client');
  const redirectUri = form.get('redirect_uri');
  if (redirectUri !== null && redirectUri !== row.redirectUri) return oauthError('invalid_grant', 'redirect_uri does not match');
  if ((await pkceChallenge(verifier)) !== row.codeChallenge) return oauthError('invalid_grant', 'PKCE verification failed');

  const client = await resolveClient(db, clientId, { now });
  if (!client) return oauthError('invalid_client');

  const scopes = parseMcpScopes(row.scopesJson);
  const tokens = newTokens(now);
  const id = pid('mcp');
  await db.insert(schema.mcpTokens).values({
    id,
    userId: row.userId,
    tokenHash: await sha256Hex(tokens.accessToken),
    name: client.name,
    agentMode: row.agentMode,
    scopesJson: JSON.stringify(scopes),
    createdAt: now,
    expiresAt: tokens.expiresAt,
    clientId,
    refreshHash: await refreshTokenHash(tokens.refreshToken),
    refreshExpiresAt: tokens.refreshExpiresAt,
  });
  // Re-authorizing the same client replaces its earlier connection rather than piling up rows. A client
  // that registered itself is one install. One known by its document has the same id on every computer
  // and in every account of the app, so signing in on a second one must not sign the first one out: only
  // its connections that have ended are replaced, and the least used ones past the limit.
  const others = and(
    eq(schema.mcpTokens.userId, row.userId),
    eq(schema.mcpTokens.clientId, clientId),
    ne(schema.mcpTokens.id, id),
    isNull(schema.mcpTokens.revokedAt),
  );
  let earlier: SQL | undefined = others;
  if (isClientDocumentUrl(clientId)) {
    // Named one by one, so a sign-in on another computer at this moment is not among them.
    const rows = await db
      .select({ id: schema.mcpTokens.id, refreshExpiresAt: schema.mcpTokens.refreshExpiresAt })
      .from(schema.mcpTokens)
      .where(others)
      .orderBy(sql`coalesce(${schema.mcpTokens.lastUsedAt}, ${schema.mcpTokens.createdAt}) desc`);
    const live = rows.filter((one) => (one.refreshExpiresAt ?? 0) > now).slice(0, DOCUMENT_CLIENT_CONNECTIONS_MAX - 1);
    earlier = and(others, inArray(schema.mcpTokens.id, rows.filter((one) => !live.includes(one)).map((one) => one.id)));
  }
  await replaceConnections(db, row.userId, id, earlier, now);
  return tokenResponse(tokens, scopes);
}

/**
 * Ends the user's connections that `earlier` picks and hands what they held to connection `id`.
 */
export async function replaceConnections(db: Db, userId: string, id: string, earlier: SQL | undefined, now = Date.now()): Promise<void> {
  // The notes that connection saved stay its own: the same client, reconnected by the same user, can
  // still change them. Matched by connection id only, never by name, so no other client gains any.
  // The same goes for the shared tasks it holds and what it logged on them, or an agent whose context
  // was reset could not pick its own work up after a reconnect.
  // Those can belong to a teammate, in a project they share, so they go by connection alone:
  // `replaced` holds only this user's own connections.
  // One batch, so a connection is never revoked with its work left behind.
  const replaced = db.select({ id: schema.mcpTokens.id }).from(schema.mcpTokens).where(earlier);
  const entry = schema.agentTaskEntries;
  const newer = alias(entry, 'newer');
  const presence = schema.agentPresence;
  const fresher = alias(presence, 'fresher');
  await db.batch([
    db
      .update(schema.captures)
      .set({ savedByConnectionId: id })
      .where(
        and(
          eq(schema.captures.userId, userId),
          inArray(schema.captures.savedByConnectionId, replaced),
        ),
      ),
    db
      .update(schema.agentTasks)
      .set({ holderConnectionId: id })
      .where(inArray(schema.agentTasks.holderConnectionId, replaced)),
    // A request id is unique in a connection. Should two replaced ones share one, the newest entry keeps it.
    db
      .update(entry)
      .set({ requestId: null })
      .where(
        and(
          inArray(entry.connectionId, replaced),
          exists(
            db.select({ id: newer.id }).from(newer).where(and(eq(newer.requestId, entry.requestId), inArray(newer.connectionId, replaced), gt(newer.id, entry.id))),
          ),
        ),
      ),
    db.update(entry).set({ connectionId: id }).where(inArray(entry.connectionId, replaced)),
    // Who is here, and how far each has read. Should two replaced ones share a name, the last one seen keeps it.
    db.delete(presence).where(
      and(
        eq(presence.userId, userId),
        inArray(presence.connectionId, replaced),
        exists(
          db
            .select({ key: fresher.agentKey })
            .from(fresher)
            .where(
              and(
                eq(fresher.userId, userId),
                eq(fresher.agentKey, presence.agentKey),
                inArray(fresher.connectionId, replaced),
                or(gt(fresher.seenAt, presence.seenAt), and(eq(fresher.seenAt, presence.seenAt), gt(fresher.connectionId, presence.connectionId))),
              ),
            ),
        ),
      ),
    ),
    db.update(presence).set({ connectionId: id }).where(and(eq(presence.userId, userId), inArray(presence.connectionId, replaced))),
    db.update(schema.agentMail).set({ connectionId: id }).where(and(eq(schema.agentMail.userId, userId), inArray(schema.agentMail.connectionId, replaced))),
    db.update(schema.mcpTokens).set({ revokedAt: now }).where(earlier),
  ]);
}

async function refresh(db: Db, form: URLSearchParams, now: number): Promise<TokenResponse | OAuthError> {
  const refreshToken = form.get('refresh_token') ?? '';
  const clientId = form.get('client_id') ?? '';
  if (!refreshToken || !clientId) return oauthError('invalid_request', 'refresh_token and client_id are required');

  const refreshHash = await refreshTokenHash(refreshToken);
  const current = (
    await db
      .select({ scopesJson: schema.mcpTokens.scopesJson })
      .from(schema.mcpTokens)
      .where(eq(schema.mcpTokens.refreshHash, refreshHash))
      .limit(1)
  )[0];
  if (!current) {
    await endReplayed(db, refreshToken, clientId, now);
    return oauthError('invalid_grant', 'the refresh token is invalid, expired or revoked');
  }
  const requested = form.get('scope');
  if (requested !== null) {
    // Checked before rotating, so a bad scope doesn't cost the client its refresh token.
    const asked = parseScopeParam(requested);
    if (!asked || asked.some((scope) => !parseMcpScopes(current.scopesJson).includes(scope))) {
      return oauthError('invalid_scope', 'a refresh cannot add scopes');
    }
  }

  const tokens = newTokens(now, refreshFamily(refreshToken) ?? undefined);
  // Rotate in one statement: the old refresh token stops working the moment a new one exists.
  const rotated = await db
    .update(schema.mcpTokens)
    .set({
      tokenHash: await sha256Hex(tokens.accessToken),
      refreshHash: await refreshTokenHash(tokens.refreshToken),
      expiresAt: tokens.expiresAt,
      refreshExpiresAt: tokens.refreshExpiresAt,
    })
    .where(
      and(
        eq(schema.mcpTokens.refreshHash, refreshHash),
        eq(schema.mcpTokens.clientId, clientId),
        isNull(schema.mcpTokens.revokedAt),
        gt(schema.mcpTokens.refreshExpiresAt, now),
      ),
    )
    .returning();
  const row = rotated[0];
  if (!row) return oauthError('invalid_grant', 'the refresh token is invalid, expired or revoked');
  const scopes = parseMcpScopes(row.scopesJson);
  return tokenResponse(tokens, scopes);
}

/**
 * A refresh token works once, so one that comes back after its connection moved on means two parties
 * hold it, and there's no telling which is the user's app: the connection ends, and the app connects
 * again (RFC 9700 §4.14.2). In the first minute after a rotation it is only refused: that is more likely
 * the app itself, asking twice at once. An app that lost its new tokens has to connect again either way.
 */
async function endReplayed(db: Db, refreshToken: string, clientId: string, now: number): Promise<void> {
  const family = refreshFamily(refreshToken);
  if (!family) return;
  const familyHash = await sha256Hex(family);
  await db
    .update(schema.mcpTokens)
    .set({ revokedAt: now })
    .where(
      and(
        // Every hash that starts with this family's ('/' sorts right after '.').
        gte(schema.mcpTokens.refreshHash, `${familyHash}.`),
        lt(schema.mcpTokens.refreshHash, `${familyHash}/`),
        eq(schema.mcpTokens.clientId, clientId),
        isNull(schema.mcpTokens.revokedAt),
        // An access token is issued with each rotation, so its expiry dates the last one.
        lte(schema.mcpTokens.expiresAt, now - REFRESH_RETRY_MS + OAUTH_ACCESS_TOKEN_TTL_MS),
      ),
    );
}

// --- Metadata --------------------------------------------------------------

export function protectedResourceMetadata(origin: string) {
  return {
    resource: origin,
    authorization_servers: [origin],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Eavesy',
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    scopes_supported: [...MCP_SCOPES],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  };
}

function parseStringArray(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}
