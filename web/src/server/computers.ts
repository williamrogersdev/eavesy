/**
 * Connecting a computer in one step (docs/connect-computer.md). `connect.sh` finds the agents on it and
 * asks here; the person allows it once in their browser; the script then collects one key per agent.
 *
 * The code is what the person compares and the link carries. The secret stays with the script, and only it
 * can collect the keys, so seeing the link or the code is not enough. Keys are made when they are
 * collected and are never stored. Each belongs to one agent on one computer: connecting again replaces
 * that computer's own keys and no other's.
 *
 * Relative imports only: the MCP Worker uses this module directly.
 */
import { and, desc, eq, gt, isNotNull, isNull, ne, or } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { pid } from '../db/ids';
import * as schema from '../db/schema';
import { appName, type ComputerAccess, type ComputerApp, isComputerApp } from '../lib/computers';
import { sha256Hex } from '../lib/sha256';
import { cleanText } from './agent-inbox';
import { replaceConnections } from './mcp-oauth';
import { type McpScope, parseMcpScopes } from './mcp-scopes';
import { MCP_TOKEN_TTL_MS, mcpTokenExpiresAt } from './mcp-token-policy';

type Db = DrizzleD1Database<typeof schema>;
type Link = typeof schema.computerLinks.$inferSelect;

export const LINK_TTL_MS = 10 * 60 * 1000;
/** As long as check_in lets a computer's name be. */
const NAME_MAX = 30;
/** One that stopped being connected is still listed this long, so it is seen to be missing. */
const GONE_SHOWN_MS = 30 * 24 * 60 * 60 * 1000;
const ROWS_MAX = 300;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const links = schema.computerLinks;
const tokens = schema.mcpTokens;

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** As it is hashed: typed or pasted, with or without its dash. */
export const plainCode = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

const nameOf = (name: string) => cleanText(name.replace(/\s+/g, ' '), NAME_MAX);

export async function startLink(db: Db, input: { computerId: string; name: string; platform: 'macos' | 'linux'; apps: string[] }, now = Date.now()) {
  const code = Array.from(randomBytes(8), (byte) => ALPHABET[byte % ALPHABET.length]).join('');
  const secret = `cl_${hex(randomBytes(32))}`;
  const codeHash = await sha256Hex(code);
  await db.insert(links).values({
    codeHash,
    secretHash: await sha256Hex(secret),
    computerId: input.computerId,
    name: nameOf(input.name) || 'This computer',
    platform: input.platform,
    appsJson: JSON.stringify([...new Set(input.apps.filter(isComputerApp))]),
    expiresAt: now + LINK_TTL_MS,
    createdAt: now,
  });
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, codeHash, secret };
}

const appsOf = (link: Link): ComputerApp[] => (JSON.parse(link.appsJson) as string[]).filter(isComputerApp);

/** What the approval page shows. Once someone answered, only they still see it. */
export async function readLink(db: Db, userId: string, code: string, now = Date.now()) {
  const codeHash = await sha256Hex(plainCode(code));
  const [link] = await db.select().from(links).where(and(eq(links.codeHash, codeHash), gt(links.expiresAt, now))).limit(1);
  if (!link || (link.userId && link.userId !== userId)) return null;
  // The name the person gave this computer last time is still its name.
  const [before] = await db.select({ computer: tokens.computer }).from(tokens).where(and(eq(tokens.userId, userId), eq(tokens.computerId, link.computerId))).orderBy(desc(tokens.createdAt)).limit(1);
  return { codeHash, name: link.givenName ?? before?.computer ?? link.name, platform: link.platform, apps: appsOf(link).map(appName), status: link.status, requestedAt: link.createdAt };
}

const GRANTS: Record<ComputerAccess, { scopes: McpScope[]; mode: 'remember' | 'recall' }> = {
  notes: { scopes: ['read', 'write'], mode: 'remember' },
  write: { scopes: ['read', 'write'], mode: 'recall' },
  read: { scopes: ['read'], mode: 'recall' },
};

/** The person's answer. False when the link ran out or was answered already. */
export async function answerLink(db: Db, userId: string, code: string, access: ComputerAccess | 'deny', name?: string, now = Date.now()): Promise<boolean> {
  const answer = access === 'deny'
    ? { status: 'denied' as const }
    : { status: 'allowed' as const, scopesJson: JSON.stringify(GRANTS[access].scopes), agentMode: GRANTS[access].mode, givenName: nameOf(name ?? '') || null };
  const answered = await db
    .update(links)
    .set({ userId, ...answer })
    .where(and(eq(links.codeHash, await sha256Hex(plainCode(code))), eq(links.status, 'waiting'), gt(links.expiresAt, now)))
    .returning({ status: links.status });
  return answered.length > 0;
}

export type Collected =
  | { status: 'waiting' | 'denied' | 'expired' }
  | { status: 'done'; name: string; email: string | null; keys: { app: ComputerApp; key: string }[] };

/** The script's side: the keys, once, when the person has allowed it. */
export async function collectKeys(db: Db, secret: string, now = Date.now()): Promise<Collected> {
  const secretHash = await sha256Hex(secret);
  // Taken in one statement, so two polls at the same moment can't both get keys.
  const [link] = await db
    .update(links)
    .set({ status: 'done' })
    .where(and(eq(links.secretHash, secretHash), eq(links.status, 'allowed'), gt(links.expiresAt, now)))
    .returning();
  if (!link?.userId) {
    const [waiting] = await db.select({ status: links.status }).from(links).where(and(eq(links.secretHash, secretHash), gt(links.expiresAt, now))).limit(1);
    return { status: waiting?.status === 'waiting' || waiting?.status === 'denied' ? waiting.status : 'expired' };
  }
  const { userId, computerId } = link;
  const name = link.givenName ?? link.name;
  const made = await Promise.all(
    appsOf(link).map(async (app) => {
      const key = `nt_${hex(randomBytes(32))}`;
      return { app, key, id: pid('mcp'), tokenHash: await sha256Hex(key) };
    }),
  );
  try {
    for (const { app, id, tokenHash } of made) {
      await db.insert(tokens).values({
        id, userId, tokenHash, name: `${appName(app)} on ${name}`,
        scopesJson: link.scopesJson ?? '["read"]', agentMode: link.agentMode ?? 'recall',
        createdAt: now, expiresAt: now + MCP_TOKEN_TTL_MS,
        computerId, computer: name, computerHost: link.name, app,
      });
      await replaceConnections(db, userId, id, and(eq(tokens.userId, userId), eq(tokens.computerId, computerId), eq(tokens.app, app), ne(tokens.id, id), isNull(tokens.revokedAt)), now);
    }
  } catch (error) {
    // The script asks again, and what was made so far is replaced then.
    await db.update(links).set({ status: 'allowed' }).where(eq(links.secretHash, secretHash));
    throw error;
  }
  const [user] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  return { status: 'done', name, email: user?.email ?? null, keys: made.map(({ app, key }) => ({ app, key })) };
}

const iso = (ms: number) => new Date(ms).toISOString();
const sameName = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** The user's computers: whether agents on each can reach this account, and when one last did. */
export async function listComputers(db: Db, userId: string, now = Date.now()) {
  const [rows, apps] = await Promise.all([
    db
      .select()
      .from(tokens)
      .where(and(eq(tokens.userId, userId), isNotNull(tokens.computerId), or(isNull(tokens.revokedAt), gt(tokens.revokedAt, now - GONE_SHOWN_MS))))
      .orderBy(desc(tokens.createdAt))
      .limit(ROWS_MAX),
    db.select().from(schema.devices).where(and(eq(schema.devices.userId, userId), ne(schema.devices.platform, 'ios'), gt(schema.devices.lastSeenAt, now - GONE_SHOWN_MS))),
  ]);
  const byComputer = new Map<string, typeof rows>();
  for (const row of rows) byComputer.set(row.computerId ?? '', [...(byComputer.get(row.computerId ?? '') ?? []), row]);
  const computers = [...byComputer].flatMap(([id, all]): Computer[] => {
    // Newest first, so the first of each agent is the one that counts.
    const latest = all.filter((row, index) => all.findIndex((other) => other.app === row.app) === index);
    const agents = latest.map((row) => ({
      agent: appName(row.app ?? ''),
      connected: !row.revokedAt && mcpTokenExpiresAt(row) > now,
      can_write: parseMcpScopes(row.scopesJson).includes('write'),
    }));
    const connected = agents.some((agent) => agent.connected);
    const ended = Math.max(...latest.map((row) => row.revokedAt ?? mcpTokenExpiresAt(row)));
    if (!connected && ended < now - GONE_SHOWN_MS) return [];
    const used = Math.max(...all.map((row) => row.lastUsedAt ?? 0));
    return [{ id, name: all[0].computer ?? 'A computer', connected, last_used: used ? iso(used) : null, agents, eavesy_app: false }];
  });
  // A computer that runs the Eavesy app but whose agents were never connected is the one to notice.
  for (const device of apps) {
    const known = computers.find((one) => rows.some((row) => row.computerId === one.id && [row.computer, row.computerHost].some((name) => name && sameName(name) === sameName(device.name))));
    if (known) known.eavesy_app = true;
    else computers.push({ id: null, name: device.name, connected: false, last_used: null, agents: [], eavesy_app: true });
  }
  return computers.sort((a, b) => Number(b.connected) - Number(a.connected) || (b.last_used ?? '').localeCompare(a.last_used ?? ''));
}
export interface Computer {
  /** Null for one that only runs the Eavesy app. */
  id: string | null;
  name: string;
  connected: boolean;
  last_used: string | null;
  agents: { agent: string; connected: boolean; can_write: boolean }[];
  eavesy_app: boolean;
}

/** Ends every connection of one computer. */
export async function disconnectComputer(db: Db, userId: string, computerId: string, now = Date.now()): Promise<boolean> {
  const ended = await db
    .update(tokens)
    .set({ revokedAt: now })
    .where(and(eq(tokens.userId, userId), eq(tokens.computerId, computerId), isNull(tokens.revokedAt)))
    .returning({ id: tokens.id });
  return ended.length > 0;
}

/** The same, asked by the computer itself with one of its keys. */
export async function leaveWithKey(db: Db, key: string, now = Date.now()): Promise<boolean> {
  const [row] = await db.select({ userId: tokens.userId, computerId: tokens.computerId }).from(tokens).where(and(eq(tokens.tokenHash, await sha256Hex(key)), isNull(tokens.revokedAt))).limit(1);
  return row?.computerId ? disconnectComputer(db, row.userId, row.computerId, now) : false;
}
