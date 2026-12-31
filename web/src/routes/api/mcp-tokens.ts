import { createFileRoute } from '@tanstack/react-router';
import { and, eq, isNull } from 'drizzle-orm';
import { mcpTokens } from '@/db/schema';
import { z } from 'zod';
import { getDb } from '@/db/client';
import * as mcpRepo from '@/db/repo/mcp';
import { wakeMacs } from '@/server/drops-hub';
import { resolveActor } from '@/server/auth';
import { resolveIngestActor } from '@/server/device-auth';
import { MCP_SCOPES, normalizeMcpScopes, parseMcpScopes } from '@/server/mcp-scopes';
import { MCP_SERVER_URL, mcpTokenExpiresAt } from '@/server/mcp-token-policy';

const createSchema = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z.array(z.enum(MCP_SCOPES)).max(MCP_SCOPES.length).optional(),
});
const preference = z.object({ id:z.string().min(1).max(100), mode:z.enum(['manual','recall','remember']) }).strict();
const activity = z.array(z.object({ tool:z.string(), at:z.number(), ok:z.boolean(), checkIn:z.string().optional() })).max(30);
function history(json:string) {
  try { return activity.parse(JSON.parse(json)).reverse(); } catch { return []; }
}
const revokeSchema = z.object({ id: z.string().min(1).max(100) });

const unauthenticated = () => Response.json({ error: 'unauthenticated' }, { status: 401 });

export const Route = createFileRoute('/api/mcp-tokens')({
  server: {
    handlers: {
      // Listing and revoking also accept the Mac app's device token (Settings →
      // Connections). Minting stays browser-only: a stolen device token must
      // not be able to make a 90-day token that outlives signing the Mac out.
      GET: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return unauthenticated();
        }
        const rows = await mcpRepo.listForUser(getDb(), actor.userId);
        return Response.json(
          rows.map((row) => ({
            id: row.id,
            name: row.name,
            mode: row.agentMode,
            activity: history(row.agentActivity),
            createdAt: row.createdAt,
            lastUsedAt: row.lastUsedAt,
            // An OAuth connection lives as long as its refresh token.
            expiresAt: row.refreshExpiresAt ?? mcpTokenExpiresAt(row),
            scopes: parseMcpScopes(row.scopesJson),
            usesLegacyUrl: row.pathAuthUsedAt !== null,
            computer: row.computerId ? row.computer : null,
          })),
        );
      },
      PATCH: async ({ request }) => {
        let actor;
        try { actor = await resolveActor(); } catch { return unauthenticated(); }
        const origin = request.headers.get('origin');
        if (origin && origin !== new URL(request.url).origin) return Response.json(null,{status:403});
        if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return Response.json(null, {status:415});
        const input = preference.safeParse(await request.json().catch(() => null));
        if (!input.success) return Response.json(null, {status:400});
        const { id, mode } = input.data;
        const db = getDb();
        const own = and(eq(mcpTokens.id,id),eq(mcpTokens.userId,actor.userId),isNull(mcpTokens.revokedAt));
        const [row] = await db.select().from(mcpTokens).where(own);
        if (!row || (row.refreshExpiresAt ?? mcpTokenExpiresAt(row)) <= Date.now()) return Response.json(null,{status:404});
        const scopes = parseMcpScopes(row.scopesJson);
        if (!scopes.includes('read') || (mode === 'remember' && !scopes.includes('write'))) return Response.json(null,{status:403});
        const [saved] = await db.update(mcpTokens).set({agentMode:mode})
          .where(and(own,eq(mcpTokens.scopesJson,row.scopesJson))).returning({mode:mcpTokens.agentMode});
        return saved ? Response.json(saved) : Response.json(null,{status:409});
      },
      POST: async ({ request }) => {
        let actor;
        try {
          actor = await resolveActor();
        } catch {
          return unauthenticated();
        }
        const parsed = createSchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
        const scopes = normalizeMcpScopes(parsed.data.scopes);
        const token = await mcpRepo.mintToken(getDb(), {
          userId: actor.userId,
          name: parsed.data.name,
          scopes,
        });
        return Response.json(
          {
            id: token.id,
            serverUrl: MCP_SERVER_URL,
            token: token.rawToken,
            expiresAt: token.expiresAt,
            scopes,
          },
          { status: 201 },
        );
      },
      DELETE: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return unauthenticated();
        }
        const parsed = revokeSchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
        await mcpRepo.revoke(getDb(), { userId: actor.userId, id: parsed.data.id });
        // A Mac app it was using is given back now, not at the Mac's next look.
        await wakeMacs(actor.userId);
        return Response.json({ ok: true });
      },
    },
  },
});
