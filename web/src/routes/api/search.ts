import { createFileRoute } from '@tanstack/react-router';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { and, desc, eq, inArray, isNull, ne, or, sql, type SQLWrapper } from 'drizzle-orm';
import type { VectorizeIndex } from '@cloudflare/workers-types';
import { getDb } from '@/db/client';
import { clampLimit } from '@/lib/http/clamp-limit';
import { embeddings, meetings, dictations, summaries, transcriptSegments, userNotes } from '@/db/schema';
import { guardUserQuota } from '@/server/rate-limit';
import { resolveIngestActor } from '@/server/device-auth';
import { createAiRunner, type CreditEnv } from '@/lib/ai/credit-runner';
import { embedTexts } from '@/lib/ai/embed';
import { escapeLike, tokenizeQuery } from '@/server/assistant-library';

type SearchItem =
  | {
      kind: 'meeting';
      score: number;
      excerpt?: string;
      meeting: { id: string; title: string; description: string; startedAt: number };
    }
  | {
      kind: 'dictation';
      score: number;
      excerpt?: string;
      dictation: { id: string; title: string; createdAt: number };
    };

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

        const db = getDb();
        // `\` escapes LIKE's wildcards; SQLite needs ESCAPE to honour it.
        const pattern = `%${escapeLike(q)}%`;
        const contains = (column: SQLWrapper) => sql`${column} LIKE ${pattern} ESCAPE '\\'`;
        const hasWildcardLiteral = q.includes('%') || q.includes('_') || q.includes('\\');
        const terms = hasWildcardLiteral ? [] : tokenizeQuery(q);
        const searchableMeetingCol = sql`lower(
          coalesce(${meetings.title}, '') || ' ' ||
          coalesce(${meetings.description}, '') || ' ' ||
          coalesce(${meetings.summaryOverrideMd}, '') || ' ' ||
          coalesce(${meetings.transcriptOverrideMd}, '') || ' ' ||
          coalesce(${summaries.tldr}, '') || ' ' ||
          coalesce(${summaries.decisionsJson}, '') || ' ' ||
          coalesce(${summaries.topicsJson}, '') || ' ' ||
          coalesce(${userNotes.contentMd}, '')
        )`;
        const directMatch =
          terms.length > 1
            ? and(...terms.map((t) => sql`${searchableMeetingCol} LIKE ${`%${escapeLike(t)}%`} ESCAPE '\\'`))
            : or(
                contains(meetings.title),
                contains(meetings.description),
                contains(meetings.summaryOverrideMd),
                contains(meetings.transcriptOverrideMd),
                contains(summaries.tldr),
                contains(summaries.decisionsJson),
                contains(summaries.topicsJson),
                contains(userNotes.contentMd),
              );
        const meetingVisible = and(
          eq(meetings.userId, actor.userId),
          isNull(meetings.deletedAt),
          or(ne(meetings.source, 'import'), eq(meetings.status, 'complete')),
        );
        const segMatch =
          terms.length > 1
            ? or(...terms.map((t) => sql`lower(${transcriptSegments.text}) LIKE ${`%${escapeLike(t)}%`} ESCAPE '\\'`))
            : contains(transcriptSegments.text);

        const [lexicalRows, segRows] = await Promise.all([
          db
            .select({
              id: meetings.id,
              title: meetings.title,
              description: meetings.description,
              startedAt: meetings.startedAt,
              summaryOverrideMd: meetings.summaryOverrideMd,
              transcriptOverrideMd: meetings.transcriptOverrideMd,
              tldr: summaries.tldr,
              decisionsJson: summaries.decisionsJson,
              topicsJson: summaries.topicsJson,
              notesMd: userNotes.contentMd,
            })
            .from(meetings)
            .leftJoin(summaries, eq(summaries.meetingId, meetings.id))
            .leftJoin(userNotes, eq(userNotes.meetingId, meetings.id))
            .where(and(meetingVisible, directMatch))
            .orderBy(desc(meetings.startedAt))
            .limit(limit),
          db
            .select({
              meetingId: transcriptSegments.meetingId,
              text: transcriptSegments.text,
            })
            .from(transcriptSegments)
            .innerJoin(meetings, eq(meetings.id, transcriptSegments.meetingId))
            .where(and(meetingVisible, segMatch))
            .orderBy(desc(meetings.startedAt), transcriptSegments.startMs)
            .limit(limit * 4),
        ]);

        const segExcerpts = new Map<string, string>();
        const segTextsByMeeting = new Map<string, string[]>();
        for (const seg of segRows) {
          if (!segExcerpts.has(seg.meetingId)) segExcerpts.set(seg.meetingId, seg.text);
          const list = segTextsByMeeting.get(seg.meetingId) ?? [];
          list.push(seg.text);
          segTextsByMeeting.set(seg.meetingId, list);
        }
        const seenLex = new Set(lexicalRows.map((m) => m.id));
        const extraSegIds = [...segExcerpts.keys()].filter((id) => !seenLex.has(id)).slice(0, limit);
        const extraRows = extraSegIds.length
          ? await db
              .select({
                id: meetings.id,
                title: meetings.title,
                description: meetings.description,
                startedAt: meetings.startedAt,
                summaryOverrideMd: meetings.summaryOverrideMd,
                transcriptOverrideMd: meetings.transcriptOverrideMd,
                tldr: summaries.tldr,
                decisionsJson: summaries.decisionsJson,
                topicsJson: summaries.topicsJson,
                notesMd: userNotes.contentMd,
              })
              .from(meetings)
              .leftJoin(summaries, eq(summaries.meetingId, meetings.id))
              .leftJoin(userNotes, eq(userNotes.meetingId, meetings.id))
              .where(and(meetingVisible, inArray(meetings.id, extraSegIds)))
              .orderBy(desc(meetings.startedAt))
          : [];

        const scoreMeeting = (meeting: (typeof lexicalRows)[number]) => {
          const hay = [
            meeting.title,
            meeting.description,
            meeting.summaryOverrideMd,
            meeting.tldr,
            meeting.decisionsJson,
            meeting.topicsJson,
            meeting.notesMd,
            meeting.transcriptOverrideMd,
            ...(segTextsByMeeting.get(meeting.id) ?? []),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!terms.length) return hay.includes(q.toLowerCase()) ? 1 : 0;
          const hits = terms.filter((t) => hay.includes(t)).length;
          return hits + (meeting.title.toLowerCase().includes(terms[0]) ? 0.5 : 0);
        };

        const rankedLexical = [...lexicalRows, ...extraRows]
          .sort((a, b) => scoreMeeting(b) - scoreMeeting(a) || b.startedAt - a.startedAt);

        const lexicalItems: SearchItem[] = rankedLexical.map((meeting, rank) => ({
          kind: 'meeting' as const,
          score: 1 / (60 + rank + 1),
          excerpt: matchingExcerpt(
            segExcerpts.get(meeting.id) ?? meeting.summaryOverrideMd ?? meeting.tldr ?? meeting.decisionsJson ?? meeting.topicsJson ?? meeting.notesMd ?? meeting.transcriptOverrideMd ?? meeting.description,
            terms.length ? terms[0] : q,
          ),
          meeting: {
            id: meeting.id,
            title: meeting.title,
            description: meeting.description,
            startedAt: meeting.startedAt,
          },
        }));

        const { env } = getCloudflareContext();
        const vectorize = (env as { VECTORIZE?: VectorizeIndex }).VECTORIZE;
        const fallback = () => Response.json({ items: lexicalItems.slice(0, limit), note: 'semantic search is unavailable; showing text matches' });
        if (!vectorize || (await guardUserQuota(actor.userId, 'search'))) return fallback();
        let queryVec: number[] | undefined;
        try {
          // Query embeddings never go through the credit pilot: without the binding there is no vector to search with.
          const ai = (env as CreditEnv).AI ? createAiRunner(env as CreditEnv, 'search-embedding') : undefined;
          if (!ai) {
            console.warn(JSON.stringify({ message: 'semantic search disabled: AI binding missing; using lexical results' }));
            return fallback();
          }
          queryVec = (await embedTexts(ai, [q]))[0];
        } catch { console.warn(JSON.stringify({ message: 'semantic search unavailable; using lexical results' })); return fallback(); }
        if (!queryVec) return fallback();

        const matches = await vectorize.query(queryVec, {
          topK: limit * 3,
          filter: { userId: actor.userId },
          returnMetadata: 'all',
        });

        const meetingIds = new Set<string>();
        const dictationIds = new Set<string>();
        for (const m of matches.matches ?? []) {
          const md = asMetadata(m.metadata);
          if (md?.sourceType === 'meeting' && md.sourceId) meetingIds.add(md.sourceId);
          if (md?.sourceType === 'dictation' && md.sourceId) dictationIds.add(md.sourceId);
        }

        const [meetingRows, dictationRows, excerpts] = await Promise.all([
          meetingIds.size
            ? db
                .select()
                .from(meetings)
                .where(
                  and(
                    eq(meetings.userId, actor.userId),
                    isNull(meetings.deletedAt),
                    or(ne(meetings.source, 'import'), eq(meetings.status, 'complete')),
                    inArray(meetings.id, [...meetingIds]),
                  ),
                )
            : Promise.resolve([]),
          dictationIds.size
            ? db
                .select()
                .from(dictations)
                .where(
                  and(
                    eq(dictations.userId, actor.userId),
                    isNull(dictations.deletedAt),
                    inArray(dictations.id, [...dictationIds]),
                  ),
                )
            : Promise.resolve([]),
          matches.matches?.length
            ? db
                .select()
                .from(embeddings)
                .where(
                  and(
                    eq(embeddings.userId, actor.userId),
                    inArray(embeddings.id, matches.matches.map((match) => String(match.id))),
                  ),
                )
            : Promise.resolve([]),
        ]);

        const meetingsById = new Map(meetingRows.map((m) => [m.id, m]));
        const dictationsById = new Map(dictationRows.map((d) => [d.id, d]));
        const excerptByVecId = new Map(excerpts.map((e) => [e.id, e.contentExcerpt]));

        const items: SearchItem[] =
          matches.matches?.map((m): SearchItem | null => {
            const md = asMetadata(m.metadata);
            const id = m.id;
            if (md.sourceType === 'meeting' && md.sourceId) {
              const meeting = meetingsById.get(md.sourceId);
              if (!meeting) return null;
              return {
                kind: 'meeting',
                score: m.score,
                excerpt: excerptByVecId.get(id),
                meeting: {
                  id: meeting.id,
                  title: meeting.title,
                  description: meeting.description,
                  startedAt: meeting.startedAt,
                },
              };
            }
            if (md.sourceType === 'dictation' && md.sourceId) {
              const d = dictationsById.get(md.sourceId);
              if (!d) return null;
              return {
                kind: 'dictation',
                score: m.score,
                excerpt: excerptByVecId.get(id),
                dictation: { id: d.id, title: d.title, createdAt: d.createdAt },
              };
            }
            return null;
          }).filter((item): item is SearchItem => item !== null) ?? [];

        // Dedup semantic chunks by recording in descending score order, then fuse lexical + semantic via RRF.
        const semanticByKey = new Map<string, SearchItem>();
        for (const item of [...items].sort((a, b) => b.score - a.score)) {
          const key = searchItemKey(item);
          if (!semanticByKey.has(key)) {
            semanticByKey.set(key, item);
          }
        }
        const semanticRanked = [...semanticByKey.values()];

        const fused = new Map<string, SearchItem>();
        const addRrf = (list: readonly SearchItem[]) => {
          list.forEach((item, rank) => {
            const key = searchItemKey(item);
            const rrf = 1 / (60 + rank + 1);
            const existing = fused.get(key);
            if (!existing) {
              fused.set(key, { ...item, score: rrf });
              return;
            }
            existing.score += rrf;
            if (!existing.excerpt && item.excerpt) {
              existing.excerpt = item.excerpt;
            }
          });
        };
        addRrf(semanticRanked);
        addRrf(lexicalItems);

        const combined = [...fused.values()].sort(
          (a, b) =>
            b.score - a.score
            || searchItemTime(b) - searchItemTime(a)
            || searchItemKey(a).localeCompare(searchItemKey(b)),
        );
        return Response.json({ items: combined.slice(0, limit) });
      },
    },
  },
});

function asMetadata(value: unknown): {
  sourceType?: 'meeting' | 'dictation';
  sourceId?: string;
} {
  if (typeof value !== 'object' || value === null) return {};
  const record = value as Record<string, unknown>;
  const sourceType = record.sourceType === 'meeting' || record.sourceType === 'dictation'
    ? record.sourceType
    : undefined;
  return {
    sourceType,
    sourceId: typeof record.sourceId === 'string' ? record.sourceId : undefined,
  };
}

function matchingExcerpt(content: string, query: string): string | undefined {
  const normalized = content.toLocaleLowerCase();
  const index = normalized.indexOf(query.toLocaleLowerCase());
  if (index < 0) return content.trim().slice(0, 240) || undefined;
  const start = Math.max(0, index - 80);
  const end = Math.min(content.length, index + query.length + 160);
  return `${start > 0 ? '…' : ''}${content.slice(start, end).trim()}${end < content.length ? '…' : ''}`;
}

function searchItemKey(item: SearchItem): string {
  return item.kind === 'meeting' ? `meeting:${item.meeting.id}` : `dictation:${item.dictation.id}`;
}

function searchItemTime(item: SearchItem): number {
  return item.kind === 'meeting' ? item.meeting.startedAt : item.dictation.createdAt;
}
