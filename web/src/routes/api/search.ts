import { createFileRoute } from '@tanstack/react-router';
import type { VectorizeIndex } from '@cloudflare/workers-types';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { getDb } from '@/db/client';
import { clampLimit } from '@/lib/http/clamp-limit';
import { guardUserQuota } from '@/server/rate-limit';
import { resolveIngestActor } from '@/server/device-auth';
import { aiRunner, type WorkersAiEnv } from '@/lib/ai/workers-ai';
import { embedTexts } from '@/lib/ai/embed';
import * as projectsRepo from '@/db/repo/projects';
import { searchItems, type SearchHit, type SemanticMatch } from '@/server/search/library';
import { SEARCH_KINDS, validTimeZone, type SearchKind } from '@/server/search/query';

/**
 * The web app's and the iPhone's search. The same search as the MCP server's `search` tool
 * (`@/server/search/library`): "meetings last week" and "pricing with Sam" are read here too.
 * `tz` is the browser's IANA zone, so "yesterday" is the user's yesterday.
 */
export const Route = createFileRoute('/api/search')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }

        const url = new URL(request.url);
        const q = url.searchParams.get('q')?.trim();
        const limit = clampLimit(url.searchParams.get('limit'), 10, 25);
        if (!q) return Response.json({ items: [] });
        const tz = url.searchParams.get('tz') ?? undefined;
        // Scope chosen with the page's filters; each wins over what the words say.
        const kinds = (url.searchParams.get('kinds') ?? '').split(',').filter(isSearchKind);
        const folderId = url.searchParams.get('project')?.trim() || undefined;
        const sinceParam = Number(url.searchParams.get('since'));
        const since = Number.isFinite(sinceParam) && sinceParam > 0 ? sinceParam : undefined;
        if (folderId && !(await projectsRepo.canUseProject(getDb(), actor.userId, folderId))) {
          return Response.json({ error: 'project_not_found' }, { status: 404 });
        }

        const { env } = getCloudflareContext();
        const result = await searchItems(getDb(), {
          userId: actor.userId,
          query: q.slice(0, 1000),
          limit,
          ...(kinds.length ? { kinds } : {}),
          ...(folderId ? { folderId } : {}),
          ...(since ? { since } : {}),
          timeZone: validTimeZone(tz) ? tz : undefined,
          semantic: (text, topK) => semanticMatches(env, actor.userId, text, topK),
        });
        return Response.json({
          items: result.hits.map(searchItem),
          understood: result.understood,
          total: result.total,
          mode: result.mode,
          ...(result.note ? { note: result.note } : {}),
        });
      },
    },
  },
});

const isSearchKind = (value: string): value is SearchKind => (SEARCH_KINDS as readonly string[]).includes(value);

type SemanticEnv = WorkersAiEnv & { VECTORIZE?: VectorizeIndex };

const UNAVAILABLE = 'Search by meaning is unavailable right now, so these are word matches only.';

/** Matches by meaning, or none with the reason: no index, the day's quota spent, or the model down. */
async function semanticMatches(env: SemanticEnv, userId: string, text: string, topK: number): Promise<{ matches: SemanticMatch[]; note?: string }> {
  if (!env.VECTORIZE || !env.AI) return { matches: [], note: UNAVAILABLE };
  if (await guardUserQuota(userId, 'search')) {
    return { matches: [], note: 'Search by meaning has reached today’s limit, so these are word matches only.' };
  }
  try {
    const [vector] = await embedTexts(aiRunner(env, 'search-embedding'), [text]);
    const found = await env.VECTORIZE.query(vector, { topK, filter: { userId }, returnMetadata: 'all' });
    return {
      matches: (found.matches ?? []).flatMap((match) => {
        const metadata = match.metadata as { sourceType?: unknown; sourceId?: unknown } | undefined;
        return typeof metadata?.sourceType === 'string' && typeof metadata.sourceId === 'string'
          ? [{ sourceType: metadata.sourceType, sourceId: metadata.sourceId, vectorId: String(match.id), score: match.score }]
          : [];
      }),
    };
  } catch {
    console.warn(JSON.stringify({ message: 'semantic search unavailable; using word matches' }));
    return { matches: [], note: UNAVAILABLE };
  }
}

/** One result as the search page and the phone read it. `meeting` and `dictation` are as they have always been. */
function searchItem(hit: SearchHit) {
  const common = {
    score: hit.score,
    ...(hit.excerpt ? { excerpt: hit.excerpt } : {}),
    ...(hit.summary && hit.summary !== hit.excerpt ? { summary: hit.summary } : {}),
    ...(hit.matchedIn.length ? { matchedIn: hit.matchedIn } : {}),
  };
  if (hit.source === 'meeting') {
    return {
      kind: 'meeting' as const,
      ...common,
      meeting: { id: hit.id, title: hit.title, description: hit.description ?? '', startedAt: hit.at, durationSec: hit.durationSec, recordingType: hit.recordingType },
      folderId: hit.folderId,
    };
  }
  if (hit.source === 'dictation') {
    return { kind: 'dictation' as const, ...common, dictation: { id: hit.id, title: hit.title, createdAt: hit.at } };
  }
  return {
    kind: 'capture' as const,
    ...common,
    capture: { id: hit.id, kind: hit.kind, title: hit.title, createdAt: hit.at, appName: hit.capture?.appName ?? null },
    folderId: hit.folderId,
  };
}
