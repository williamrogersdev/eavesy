import { and, desc, eq, gte, inArray, isNull, lte, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { VectorizeIndex } from '@cloudflare/workers-types';
import type { AppDb } from '@/db/client';
import { meetings, transcriptSegments } from '@/db/schema';
import { embedTexts, type WorkersAiRunner } from '@/lib/ai/embed';
import { answerLibrary, type LibraryAnswer, type LibrarySource } from '@/lib/ai/library-answer';
import { candidateMeetingIds } from '@/server/search/library';
import { parseSearchQuery } from '@/server/search/query';
/** How many recordings passages are read from: the best word matches, plus the ones close in meaning. */
const CANDIDATE_RECORDINGS = 40;
/** With no candidate from the index, lines are read from this many of the newest recordings in range. */
const FALLBACK_RECORDINGS = 300;
const STOP = new Set(['the', 'and', 'for', 'was', 'are', 'did', 'how', 'why', 'who', 'can', 'our', 'your', 'across', 'recording', 'recordings', 'titled', 'what', 'when', 'where', 'which', 'with', 'this', 'that', 'have', 'were', 'does', 'about', 'from', 'they', 'their', 'there', 'would', 'could', 'should', 'meeting', 'meetings']);
export function requestedRecordingTitle(question: string): string | undefined {
  return /\brecording\s+titled\s+["“]([^"”]+)["”]/iu.exec(question)?.[1].trim();
}
export function queryTerms(question: string): string[] {
  const title = requestedRecordingTitle(question);
  const detail = title ? question.replace(title, '') : question;
  return [...new Set(searchFold(detail).match(/[\p{L}\p{N}]{3,}/gu) ?? [])].filter(t => !STOP.has(t)).slice(0, 16);
}
// SQLite lower() only folds ASCII. Fold the non-ASCII case variants present
// in this bounded query explicitly, then let SQLite handle ASCII. This keeps
// case-insensitive accented/Cyrillic matching without scanning rows in JS.
function searchFold(text: string): string { return text.toLowerCase().replace(/i\u0307/gu, 'i'); }
function folded(column: SQLWrapper, query: string): SQL {
  let expression = sql`lower(${column})`;
  const normalized = searchFold(query);
  if (normalized.includes('i')) {
    expression = sql`replace(replace(${expression}, 'İ', 'i'), 'i\u0307', 'i')`;
  }
  for (const char of new Set(normalized)) {
    const upper = char.toUpperCase();
    if (upper !== char && [...upper].length === 1 && upper.charCodeAt(0) > 127 && char.charCodeAt(0) > 127) {
      // Numeric Unicode code points are SQL constants, never user SQL. This
      // avoids multiplying bound parameters across every lexical term.
      const from = sql.raw(String(upper.codePointAt(0) ?? 0));
      const to = sql.raw(String(char.codePointAt(0) ?? 0));
      expression = sql`replace(${expression}, char(${from}), char(${to}))`;
    }
  }
  return expression;
}
const fields = { id: transcriptSegments.id, meetingId: meetings.id, title: meetings.title, startMs: transcriptSegments.startMs, endMs: transcriptSegments.endMs, text: transcriptSegments.text };
type LibrarySearchOptions = { ai?: WorkersAiRunner; embedAi?: WorkersAiRunner; vectorize?: Pick<VectorizeIndex, 'query'>; now?: number; timeZone?: string };
/** Said when the words were looked for in the newest recordings only (a match by meaning can still come from an older one), so "nothing found" is not read as "not in the library". */
export const NARROWED_WARNING = `The words were looked for in the ${FALLBACK_RECORDINGS} newest recordings in range only. Older recordings may hold more.`;
/** The passages for a question. `narrowed` is set when older recordings were left unread, also when nothing was found. */
export async function librarySearch(db: AppDb, userId: string, question: string, opts: LibrarySearchOptions = {}): Promise<{ sources: LibrarySource[]; narrowed: boolean }> {
  const state = { narrowed: false };
  const sources = await findSources(db, userId, question, opts, state);
  return { sources, narrowed: state.narrowed };
}
export async function librarySources(db: AppDb, userId: string, question: string, opts: LibrarySearchOptions = {}): Promise<LibrarySource[]> {
  return (await librarySearch(db, userId, question, opts)).sources;
}
async function findSources(db: AppDb, userId: string, question: string, opts: LibrarySearchOptions, state: { narrowed: boolean }): Promise<LibrarySource[]> {
  const complete = and(eq(meetings.userId, userId), isNull(meetings.deletedAt), eq(meetings.status, 'complete'));
  let owner = complete;
  const title = requestedRecordingTitle(question);
  if (title) {
    // Explicit source scope is authoritative: never answer from a different
    // recording simply because its embedding is similar. No AI call needed.
    const terms = queryTerms(question);
    const hits = terms.map(term => sql`CASE WHEN instr(${folded(transcriptSegments.text, term)}, ${term}) > 0 THEN 1 ELSE 0 END`);
    const score = hits.length ? sql`(${sql.join(hits, sql` + `)})` : sql`0`;
    const rows = await db.select(fields).from(transcriptSegments).innerJoin(meetings, eq(meetings.id, transcriptSegments.meetingId))
      .where(and(owner, sql`${folded(sql`trim(${meetings.title})`, title)} = ${searchFold(title)}`))
      .orderBy(desc(score), desc(meetings.startedAt), transcriptSegments.startMs).limit(257);
    return boundedSources(rows, 256);
  }
  // "What did we say about pricing last week": the time is a range to look in, not words to look for.
  const parsed = parseSearchQuery(question, { now: opts.now, timeZone: opts.timeZone });
  const ranged = parsed.since !== undefined || parsed.until !== undefined;
  if (ranged) {
    owner = and(complete, parsed.since === undefined ? undefined : gte(meetings.startedAt, parsed.since), parsed.until === undefined ? undefined : lte(meetings.startedAt, parsed.until));
  }
  const wanted = new Set([...parsed.terms, ...parsed.phrases.flatMap(phrase => phrase.split(' ')), ...parsed.people.flatMap(name => name.split(' '))]);
  const terms = ranged ? queryTerms(question).filter(term => wanted.has(term)) : queryTerms(question);
  const semantic: string[] = [];
  // `embedAi` lets a caller embed the question on a different runner than the one that writes answers.
  const embedAi = opts.embedAi ?? opts.ai;
  // A question that only names a time is a listing: no model call for it.
  if (embedAi && opts.vectorize && !(ranged && !terms.length)) {
    try {
      const [vector] = await embedTexts(embedAi, [question]);
      // Filter on `userId` alone: it is the only metadata the index is built on
      // (docs/DEPLOY.md), and Vectorize refuses a filter on anything else. The
      // kind is checked here instead.
      const matches = await opts.vectorize.query(vector, { topK: 30, filter: { userId }, returnMetadata: 'all' });
      for (const match of matches.matches) {
        if (match.metadata?.sourceType === 'meeting' && typeof match.metadata.sourceId === 'string') semantic.push(match.metadata.sourceId);
      }
    } catch (error) {
      // Without search by meaning the words can still find passages; with no words there is nothing to fall back on.
      if (!terms.length) throw error;
      console.error('Library search by meaning failed; using word matches', error);
    }
  }
  if (!terms.length && !semantic.length) {
    if (!ranged) return [];
    // Only a time was named: how the longest recordings of that range begin.
    const rows = await db.select(fields).from(transcriptSegments).innerJoin(meetings, eq(meetings.id, transcriptSegments.meetingId))
      .where(and(owner, sql`${meetings.id} IN (SELECT id FROM meetings WHERE ${owner} ORDER BY coalesce(duration_sec, 0) DESC, started_at DESC LIMIT 8)`))
      .orderBy(desc(meetings.startedAt), transcriptSegments.startMs).limit(240);
    const perRecording = new Map<string, number>();
    return boundedSources(rows.filter(row => { const n = perRecording.get(row.meetingId) ?? 0; perRecording.set(row.meetingId, n + 1); return n < 6; }), 48);
  }
  const hits = terms.map(term => sql`instr(${folded(transcriptSegments.text, term)}, ${term}) > 0`);
  const lexical = hits.length ? sql`(${sql.join(hits.map(hit => sql`CASE WHEN ${hit} THEN 1 ELSE 0 END`), sql` + `)})` : sql`0`;
  const semanticHit = sql`${meetings.id} IN (SELECT value FROM json_each(${JSON.stringify(semantic)}))`;
  const semanticScore = semantic.length ? sql`CASE WHEN ${semanticHit} THEN 1 ELSE 0 END` : sql`0`;
  // The search index names the recordings the words are in, so only their lines are read. With no
  // candidate (a part of a word, or a word the index splits differently) the newest recordings are read.
  const candidates = terms.length ? await candidateMeetingIds(db, userId, parsed, CANDIDATE_RECORDINGS, { since: parsed.since, until: parsed.until }) : [];
  // That fallback stops at the newest recordings in range, so its cost does not grow with the library.
  const newest = candidates.length ? [] : (await db.select({ id: meetings.id }).from(meetings).where(owner).orderBy(desc(meetings.startedAt)).limit(FALLBACK_RECORDINGS + 1)).map(row => row.id);
  const narrowed = newest.length > FALLBACK_RECORDINGS;
  const within = sql`${meetings.id} IN (SELECT value FROM json_each(${JSON.stringify([...new Set([...(candidates.length ? candidates : newest.slice(0, FALLBACK_RECORDINGS)), ...semantic])])}))`;
  // Rank in SQL BEFORE limiting, so older relevant evidence cannot be crowded
  // out by recent segments matching common words. Hydrate only current rows.
  const rows = await db.select(fields).from(transcriptSegments).innerJoin(meetings, eq(meetings.id, transcriptSegments.meetingId))
    .where(and(owner, within, or(...hits, ...(semantic.length ? [semanticHit] : []))))
    .orderBy(desc(sql`${lexical} * 3 + ${semanticScore}`), desc(meetings.startedAt), transcriptSegments.startMs).limit(240);
  // Diverse recordings first, then fill unused space with additional context.
  const counts = new Map<string, number>();
  const diverse = rows.filter(row => { const n = counts.get(row.meetingId) ?? 0; counts.set(row.meetingId, n + 1); return n < 6; });
  const ids = new Set(diverse.map(row => row.id));
  const sources = boundedSources([...diverse, ...rows.filter(row => !ids.has(row.id))], 48);
  // Older recordings were not read: the answer must not claim the whole library lacks it.
  state.narrowed = narrowed;
  if (narrowed && sources.length) sources[0] = { ...sources[0], contextTruncated: true };
  return sources;
}
function boundedSources(rows: LibrarySource[], limit: number): LibrarySource[] {
  let remaining = 24_000;
  const result: LibrarySource[] = [];
  // Deliberately report any omitted candidate, including normal top-K
  // selection: an abstention does not prove that the whole library lacks it.
  let truncated = rows.length > limit;
  for (const row of rows) {
    const text = row.text.slice(0, 1200);
    if (!text.trim()) continue;
    if (text.length > remaining) { truncated = true; continue; }
    if (row.text.length > 1200) truncated = true;
    result.push({ ...row, text }); remaining -= text.length;
    if (result.length === limit) break;
  }
  if (truncated && result.length) result[0] = { ...result[0], contextTruncated: true };
  return result;
}

export async function askLibrary(db: AppDb, userId: string, question: string, opts: { ai: WorkersAiRunner; embedAi?: WorkersAiRunner; vectorize?: Pick<VectorizeIndex, 'query'> }): Promise<LibraryAnswer> {
  const { sources, narrowed } = await librarySearch(db, userId, question, opts);
  const answer = await answerLibrary(opts.ai, question, sources);
  // Nothing found in the newest recordings is not "the library does not have it".
  if (!answer.claims.length) return narrowed ? { ...answer, warnings: [...(answer.warnings ?? []), NARROWED_WARNING] } : answer;
  // Sources can be edited or deleted while inference runs. Reject the entire
  // answer if any cited source changed, instead of displaying stale evidence.
  const ids = [...new Set(answer.claims.flatMap(c => c.citations.map(s => s.id)))];
  const current = await db.select({ id: transcriptSegments.id, text: transcriptSegments.text, startMs: transcriptSegments.startMs, endMs: transcriptSegments.endMs, meetingId: meetings.id })
    .from(transcriptSegments).innerJoin(meetings, eq(meetings.id, transcriptSegments.meetingId))
    .where(and(eq(meetings.userId, userId), isNull(meetings.deletedAt), eq(meetings.status, 'complete'), inArray(transcriptSegments.id, ids)));
  const latest = new Map(current.map(s => [s.id, s]));
  for (const citation of answer.claims.flatMap(c => c.citations)) {
    const source = latest.get(citation.id);
    if (!source || source.meetingId !== citation.meetingId || source.startMs !== citation.startMs || source.endMs !== citation.endMs || source.text.slice(0, 1200) !== citation.text) return { abstained: true, claims: [] };
  }
  return answer;
}
