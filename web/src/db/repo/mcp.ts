import { and, eq, isNull } from 'drizzle-orm';
import type { AppDb } from '../client';
import { encode } from '../codec';
import { pid } from '../ids';
import { mcpTokens } from '../schema';
import { sha256Hex } from '@/lib/sha256';
import type { McpScope } from '@/server/mcp-scopes';
import { MCP_TOKEN_TTL_MS } from '@/server/mcp-token-policy';

export type Scope = McpScope;

export async function mintToken(
  db: AppDb,
  args: { userId: string; name: string; scopes?: Scope[] },
): Promise<{ id: string; rawToken: string; expiresAt: number }> {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  const rawToken =
    'nt_' +
    Array.from(buf)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  const tokenHash = await sha256Hex(rawToken);

  const id = pid('mcp');
  const createdAt = Date.now();
  const expiresAt = createdAt + MCP_TOKEN_TTL_MS;
  await db.insert(mcpTokens).values({
    id,
    userId: args.userId,
    tokenHash,
    name: args.name,
    scopesJson: encode(args.scopes ?? ['read']),
    createdAt,
    expiresAt,
  });
  return { id, rawToken, expiresAt };
}

export async function listForUser(db: AppDb, userId: string) {
  return await db
    .select()
    .from(mcpTokens)
    .where(and(eq(mcpTokens.userId, userId), isNull(mcpTokens.revokedAt)));
}

export async function revoke(db: AppDb, args: { userId: string; id: string }) {
  await db
    .update(mcpTokens)
    .set({ revokedAt: Date.now() })
    .where(and(eq(mcpTokens.id, args.id), eq(mcpTokens.userId, args.userId)));
}
