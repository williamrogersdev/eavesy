/**
 * The one search every surface calls: the hosted MCP server and REST API, the web app's search page,
 * the in-app assistant (and the iPhone's Ask), and transcript search. It reads the query
 * (`query.ts`), ranks word matches from the FTS5 index (`drizzle/0066_search_index.sql`) by BM25,
 * fuses them with matches by meaning from Vectorize when the caller offers them, and returns each
 * hit with its summary and the passage that matched. See `docs/SEARCH.md`.
 */
import { and, eq, gte, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { AppDb } from '@/db/client';
import { teamReadableExists } from '@/db/repo/team-access';
import { captures, dictations, embeddings, meetings } from '@/db/schema';
import { readableCaptures } from '@/server/project-sharing';
import { ftsMatch, isBrowse, parseSearchQuery, SEARCH_KINDS, validTimeZone, type ParsedQuery, type RecordingType, type SearchKind } from './query';

type CaptureKind = Exclude<SearchKind, 'meeting' | 'dictation'>;
const CAPTURE_KINDS: readonly CaptureKind[] = ['note', 'image', 'video', 'audio'];

const SUMMARY_CHARS = 400;
const EXCERPT_CHARS = 320;
/** Start and end of a matched word in a snippet, taken out before it is returned. */
const MARK_START = '\u0002';
const MARK_END = '\u0003';
/** BM25 weights for title, people, summary, notes, body, user_id. */
const WEIGHTS = sql.raw('8.0, 6.0, 4.0, 4.0, 1.0, 0.0');
const RRF_K = 20;
/** A match by meaning counts a little less than a word match at the same rank. */
const SEMANTIC_WEIGHT = 0.7;
/** Matches by meaning this far below the best one, or below the floor, are noise. */
/** What a match on only some of the words counts for. */
const PARTIAL_WEIGHT = 0.4;
/** A question this short is answered from the index alone when it fills the page. */
const SHORT_QUERY_WORDS = 2;
const SEMANTIC_FLOOR = 0.5;
const SEMANTIC_SPREAD = 0.15;
/** Counts per day are given for a range up to this long. */
const BY_DAY_MAX_DAYS = 62;

export interface SemanticMatch {
  sourceType: string;
  sourceId: string;
  vectorId: string;
  score: number;
}

export interface SearchRequest {
  userId: string;
  /** What the person typed. Empty lists the newest items. */
  query: string;
  /** Explicit filters win over what the query says. */
  kinds?: readonly SearchKind[];
  since?: number;
  until?: number;
  folderId?: string;
  recordingType?: RecordingType;
  limit: number;
  now?: number;
  /** IANA zone for "today" and "last week". UTC when left out. */
  timeZone?: string;
  /** Also what the user may read as a team owner or admin. */
  includeTeam?: boolean;
  /** Also the notes teammates share in projects the user was added to. A hit's ownerId says whose it is. */
  sharedNotes?: boolean;
  /**
   * Matches by meaning, best first. Called only when word matches don't fill the page, so a search
   * the index answers costs no model call. The note says why it could not run.
   */
  semantic?: (text: string, topK: number) => Promise<{ matches: SemanticMatch[]; note?: string }>;
}

export interface SearchHit {
  source: 'meeting' | 'dictation' | 'capture';
  id: string;
  kind: SearchKind;
  ownerId: string;
  title: string;
  /** When it was recorded or captured, epoch ms. */
  at: number;
  durationSec: number | null;
  folderId: string | null;
  status?: string;
  /** A recording's stored description. */
  description?: string;
  /** For a recording: a meeting or a voice note. */
  recordingType?: RecordingType;
  /** A recording's summary, cut short. */
  summary: string | null;
  /** The passage that matched, or the start of the text when listing. */
  excerpt: string | null;
  /** Where the words were found: title, people, summary, notes, transcript, text, meaning. */
  matchedIn: string[];
  /** 0 to 1, higher is better. 0 when listing. */
  score: number;
  /** savedBy: for a note an assistant saved, the connection that saved it. */
  capture?: { captureMode: string; appName: string | null; windowTitle: string | null; pageUrl: string | null; savedBy: string | null; savedByConnectionId: string | null; noteAuthor: string | null; webNote: boolean };
}

export interface Understood {
  /** The words looked for, after time, kind and filler words were taken out. */
  words?: string;
  people?: string[];
  since?: string;
  until?: string;
  kinds?: SearchKind[];
  recording_type?: RecordingType;
}

export interface SearchResult {
  hits: SearchHit[];
  /** `browse`: the query named only a time or a kind, so items are listed. `search`: words were matched. */
  mode: 'browse' | 'search';
  /** Browse: how many items are in range. Search: how many matched, at least. */
  total: number;
  understood: Understood;
  /** Browse over a time range with more items than fit: how many each day, oldest first. */
  byDay?: { date: string; count: number }[];
  /** How the words were matched. */
  matched: 'none' | 'words' | 'words+meaning' | 'meaning';
  note?: string;
}

/** SQL for "this row of `meetings` is a meeting" (or, negated, a voice note). Never NULL, so the negation holds. */
function recordingTypeIs(type: RecordingType): SQL {
  const isMeeting = sql`(coalesce(${meetings.kind}, '') = 'meeting' OR coalesce(${meetings.transcriptKind}, '') = 'conversation' OR ${meetings.calendarEventId} IS NOT NULL OR ${meetings.source} = 'bot')`;
  return type === 'meeting' ? isMeeting : sql`NOT ${isMeeting}`;
}

/** The same rule in code, for labelling a row. */
export function recordingTypeOf(row: { kind: string | null; transcriptKind: string | null; calendarEventId: string | null; source: string }): RecordingType {
  return row.kind === 'meeting' || row.transcriptKind === 'conversation' || row.calendarEventId !== null || row.source === 'bot'
    ? 'meeting'
    : 'voice_note';
}

interface Scope {
  kinds: SearchKind[];
  captureKinds: CaptureKind[];
  wantMeetings: boolean;
  wantDictations: boolean;
  since?: number;
  until?: number;
  recordingType?: RecordingType;
}

const ownMeeting = (userId: string) =>
  and(eq(meetings.userId, userId), isNull(meetings.deletedAt), or(ne(meetings.source, 'import'), eq(meetings.status, 'complete')));

function meetingFilters(req: SearchRequest, scope: Scope): SQL | undefined {
  return and(
    scope.since === undefined ? undefined : gte(meetings.startedAt, scope.since),
    scope.until === undefined ? undefined : lte(meetings.startedAt, scope.until),
    req.folderId ? eq(meetings.folderId, req.folderId) : undefined,
    scope.recordingType ? recordingTypeIs(scope.recordingType) : undefined,
  );
}

function dictationWhere(req: SearchRequest, scope: Scope): SQL | undefined {
  return and(
    eq(dictations.userId, req.userId),
    isNull(dictations.deletedAt),
    scope.since === undefined ? undefined : gte(dictations.createdAt, scope.since),
    scope.until === undefined ? undefined : lte(dictations.createdAt, scope.until),
  );
}

function captureWhere(req: SearchRequest, scope: Scope): SQL | undefined {
  return and(
    req.sharedNotes ? readableCaptures(req.userId) : eq(captures.userId, req.userId),
    isNull(captures.deletedAt),
    inArray(captures.kind, scope.captureKinds),
    req.folderId ? eq(captures.folderId, req.folderId) : undefined,
    scope.since === undefined ? undefined : gte(captures.createdAt, scope.since),
    scope.until === undefined ? undefined : lte(captures.createdAt, scope.until),
  );
}

function clip(text: string | null | undefined, max: number): string | null {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const hasMark = (text: string | null | undefined): text is string => typeof text === 'string' && text.includes(MARK_START);
const unmark = (text: string) => text.replaceAll(MARK_START, '').replaceAll(MARK_END, '');

/** The first snippet a query word is in, cleaned up, with where it came from. */
function bestSnippet(candidates: [where: string, snippet: string | null | undefined][]): { matchedIn: string[]; excerpt: string | null } {
  const matchedIn: string[] = [];
  let excerpt: string | null = null;
  for (const [where, snippet] of candidates) {
    if (!hasMark(snippet)) continue;
    matchedIn.push(where);
    // The title and the people are shown beside the result already.
    if (excerpt === null && where !== 'title' && where !== 'people') excerpt = clip(unmark(snippet), EXCERPT_CHARS);
  }
  return { matchedIn, excerpt };
}

const MEETING_COLUMNS = sql`
  ${meetings.id} AS id, ${meetings.userId} AS user_id, ${meetings.title} AS title, ${meetings.startedAt} AS started_at,
  ${meetings.durationSec} AS duration_sec, ${meetings.folderId} AS folder_id, ${meetings.status} AS status,
  ${meetings.source} AS source, ${meetings.kind} AS meeting_kind, ${meetings.transcriptKind} AS transcript_kind, ${meetings.calendarEventId} AS calendar_event_id,
  substr(${meetings.description}, 1, ${SUMMARY_CHARS * 2}) AS description,
  substr(coalesce(nullif(trim(${meetings.summaryOverrideMd}), ''), (SELECT tldr FROM summaries WHERE summaries.meeting_id = ${meetings.id}), nullif(${meetings.description}, '')), 1, ${SUMMARY_CHARS * 2}) AS summary`;

interface MeetingRow {
  description: string | null;
  id: string;
  user_id: string;
  title: string;
  started_at: number;
  duration_sec: number | null;
  folder_id: string | null;
  status: string;
  source: string;
  transcript_kind: string | null;
  calendar_event_id: string | null;
  meeting_kind: string | null;
  summary: string | null;
  // Search only.
  score?: number;
  hl_title?: string;
  hl_people?: string;
  sn_summary?: string;
  sn_notes?: string;
  sn_body?: string;
  // Listing only.
  opening?: string | null;
}

function meetingHit(row: MeetingRow, viewerId: string): SearchHit {
  // A teammate's own notes on their recording are theirs alone.
  const notes = row.user_id === viewerId ? row.sn_notes : null;
  const { matchedIn, excerpt } = bestSnippet([
    ['title', row.hl_title],
    ['people', row.hl_people],
    ['transcript', row.sn_body],
    ['notes', notes],
    ['summary', row.sn_summary],
  ]);
  const summary = clip(row.summary, SUMMARY_CHARS);
  return {
    source: 'meeting',
    id: row.id,
    kind: 'meeting',
    ownerId: row.user_id,
    title: row.title,
    at: row.started_at,
    durationSec: row.duration_sec,
    folderId: row.folder_id,
    status: row.status,
    description: row.description ?? '',
    recordingType: recordingTypeOf({ kind: row.meeting_kind, transcriptKind: row.transcript_kind, calendarEventId: row.calendar_event_id, source: row.source }),
    summary,
    excerpt: excerpt ?? clip(row.opening, EXCERPT_CHARS),
    matchedIn,
    score: 0,
  };
}

const CAPTURE_COLUMNS = sql`
  ${captures.id} AS id, ${captures.userId} AS user_id, ${captures.kind} AS kind, ${captures.captureMode} AS capture_mode,
  ${captures.title} AS title, ${captures.durationSec} AS duration_sec, ${captures.folderId} AS folder_id,
  ${captures.createdAt} AS created_at, ${captures.appName} AS app_name, ${captures.windowTitle} AS window_title, ${captures.pageUrl} AS page_url,
  CASE WHEN ${captures.kind} = 'note' AND ${captures.source} = 'web' THEN ${captures.appName} END AS saved_by,
  CASE WHEN ${captures.kind} = 'note' AND ${captures.source} = 'web' THEN ${captures.savedByConnectionId} END AS saved_by_connection_id,
  ${captures.noteAuthor} AS note_author, (${captures.kind} = 'note' AND ${captures.source} = 'web') AS web_note`;
/** A note or context capture's text can run long, so a listing reads only its start. */
const CAPTURE_OPENING = sql`substr(coalesce(nullif(trim(${captures.userNote}), ''), nullif(trim(${captures.selectedText}), ''), nullif(trim(${captures.transcript}), ''), ${captures.contextMd}), 1, ${EXCERPT_CHARS * 2})`;

interface CaptureRow {
  id: string;
  user_id: string;
  kind: CaptureKind;
  capture_mode: string;
  title: string;
  duration_sec: number | null;
  folder_id: string | null;
  created_at: number;
  app_name: string | null;
  saved_by?: string | null;
  saved_by_connection_id?: string | null;
  note_author?: string | null;
  web_note?: number | null;
  window_title: string | null;
  page_url: string | null;
  opening: string | null;
  score?: number;
  hl_title?: string;
  sn_summary?: string;
  sn_notes?: string;
  sn_body?: string;
}

function captureHit(row: CaptureRow): SearchHit {
  const { matchedIn, excerpt } = bestSnippet([
    ['title', row.hl_title],
    ['notes', row.sn_notes],
    ['text', row.sn_body],
    ['app', row.sn_summary],
  ]);
  return {
    source: 'capture',
    id: row.id,
    kind: row.kind,
    ownerId: row.user_id,
    title: row.title,
    at: row.created_at,
    durationSec: row.duration_sec,
    folderId: row.folder_id,
    summary: null,
    // What matched in the app or window name is shown beside the result, so the text opens the excerpt.
    excerpt: matchedIn.includes('notes') || matchedIn.includes('text') ? excerpt : clip(row.opening, EXCERPT_CHARS),
    matchedIn,
    score: 0,
    capture: { captureMode: row.capture_mode, appName: row.app_name, windowTitle: row.window_title, pageUrl: row.page_url, savedBy: row.saved_by ?? null, savedByConnectionId: row.saved_by_connection_id ?? null, noteAuthor: row.note_author ?? null, webNote: !!row.web_note },
  };
}

const DICTATION_COLUMNS = sql`
  ${dictations.id} AS id, ${dictations.userId} AS user_id, ${dictations.title} AS title, ${dictations.durationSec} AS duration_sec,
  ${dictations.createdAt} AS created_at, substr(coalesce(${dictations.cleanedText}, ${dictations.transcript}), 1, ${EXCERPT_CHARS * 2}) AS opening`;

interface DictationRow {
  id: string;
  user_id: string;
  title: string;
  duration_sec: number;
  created_at: number;
  opening: string | null;
  score?: number;
  hl_title?: string;
  sn_body?: string;
}

function dictationHit(row: DictationRow): SearchHit {
  const { matchedIn, excerpt } = bestSnippet([
    ['title', row.hl_title],
    ['text', row.sn_body],
  ]);
  return {
    source: 'dictation',
    id: row.id,
    kind: 'dictation',
    ownerId: row.user_id,
    title: row.title,
    at: row.created_at,
    durationSec: row.duration_sec,
    folderId: null,
    summary: null,
    excerpt: excerpt ?? clip(row.opening, EXCERPT_CHARS),
    matchedIn,
    score: 0,
  };
}

const snippet = (column: number, tokens: number) => sql`snippet(search_fts, ${sql.raw(String(column))}, char(2), char(3), '…', ${sql.raw(String(tokens))})`;
const highlight = (column: number) => sql`highlight(search_fts, ${sql.raw(String(column))}, char(2), char(3))`;

/**
 * The index is the outer loop of each query (CROSS JOIN fixes the order): left to choose, SQLite
 * starts from the source table when a date filter looks selective and runs the match once per row.
 */
function ftsFrom(source: 'meeting' | 'dictation' | 'capture', table: SQL, id: SQL): SQL {
  return sql`FROM search_fts
    CROSS JOIN search_docs ON search_docs.id = search_fts.rowid AND search_docs.source = ${source}
    CROSS JOIN ${table} ON ${id} = search_docs.item_id`;
}

async function matchMeetings(db: AppDb, match: string, where: SQL | undefined, limit: number): Promise<MeetingRow[]> {
  return db.all<MeetingRow>(sql`
    SELECT ${MEETING_COLUMNS}, bm25(search_fts, ${WEIGHTS}) AS score,
      ${highlight(0)} AS hl_title, ${highlight(1)} AS hl_people,
      ${snippet(2, 40)} AS sn_summary, ${snippet(3, 40)} AS sn_notes, ${snippet(4, 48)} AS sn_body
    ${ftsFrom('meeting', sql`meetings`, sql`${meetings.id}`)}
    WHERE search_fts MATCH ${match} AND ${where ?? sql`1`}
    ORDER BY score, ${meetings.startedAt} DESC
    LIMIT ${limit}`);
}

async function matchDictations(db: AppDb, match: string, where: SQL | undefined, limit: number): Promise<DictationRow[]> {
  return db.all<DictationRow>(sql`
    SELECT ${DICTATION_COLUMNS}, bm25(search_fts, ${WEIGHTS}) AS score, ${highlight(0)} AS hl_title, ${snippet(4, 48)} AS sn_body
    ${ftsFrom('dictation', sql`dictations`, sql`${dictations.id}`)}
    WHERE search_fts MATCH ${match} AND ${where ?? sql`1`}
    ORDER BY score, ${dictations.createdAt} DESC
    LIMIT ${limit}`);
}

async function matchCaptures(db: AppDb, match: string, where: SQL | undefined, limit: number): Promise<CaptureRow[]> {
  return db.all<CaptureRow>(sql`
    SELECT ${CAPTURE_COLUMNS}, ${CAPTURE_OPENING} AS opening, bm25(search_fts, ${WEIGHTS}) AS score, ${highlight(0)} AS hl_title,
      ${snippet(2, 24)} AS sn_summary, ${snippet(3, 40)} AS sn_notes, ${snippet(4, 48)} AS sn_body
    ${ftsFrom('capture', sql`captures`, sql`${captures.id}`)}
    WHERE search_fts MATCH ${match} AND ${where ?? sql`1`}
    ORDER BY score, ${captures.createdAt} DESC
    LIMIT ${limit}`);
}

interface Ranked {
  hit: SearchHit;
  /** BM25: lower is better. */
  bm25: number;
}

/** Word matches across every kind in scope, best first. `mode` as in `ftsMatch`. */
async function wordMatches(db: AppDb, req: SearchRequest, scope: Scope, parsed: ParsedQuery, mode: 'all' | 'any', limit: number): Promise<Ranked[]> {
  const own = ftsMatch(parsed, mode, { owner: req.userId });
  if (!own) return [];
  // A teammate's recordings are matched without their private notes, and are not narrowed by owner in the index.
  const team = req.includeTeam ? ftsMatch(parsed, mode, { notes: false }) : null;
  const shared = req.sharedNotes && scope.captureKinds.includes('note') ? ftsMatch(parsed, mode, { notes: false }) : null;
  const filters = meetingFilters(req, scope);
  const [ownMeetings, teamMeetings, dictationRows, captureRows, sharedRows] = await Promise.all([
    scope.wantMeetings ? matchMeetings(db, own, and(ownMeeting(req.userId), filters), limit) : [],
    scope.wantMeetings && team ? matchMeetings(db, team, and(ne(meetings.userId, req.userId), teamReadableExists(req.userId), filters), limit) : [],
    scope.wantDictations ? matchDictations(db, own, dictationWhere(req, scope), limit) : [],
    scope.captureKinds.length ? matchCaptures(db, own, captureWhere(req, scope), limit) : [],
    shared ? matchCaptures(db, shared, and(ne(captures.userId, req.userId), captureWhere(req, scope)), limit) : [],
  ]);
  return [
    ...ownMeetings.map((row) => ({ hit: meetingHit(row, req.userId), bm25: row.score ?? 0 })),
    ...teamMeetings.map((row) => ({ hit: meetingHit(row, req.userId), bm25: row.score ?? 0 })),
    ...dictationRows.map((row) => ({ hit: dictationHit(row), bm25: row.score ?? 0 })),
    ...[...captureRows, ...sharedRows].map((row) => ({ hit: captureHit(row), bm25: row.score ?? 0 })),
  ].sort((a, b) => a.bm25 - b.bm25 || b.hit.at - a.hit.at);
}

const keyOf = (hit: Pick<SearchHit, 'source' | 'id'>) => `${hit.source}:${hit.id}`;

/** The rows behind matches by meaning that are in scope, best first, each with the chunk that matched. */
async function semanticHits(db: AppDb, req: SearchRequest, scope: Scope, matches: SemanticMatch[]): Promise<SearchHit[]> {
  const top = matches.reduce((best, match) => Math.max(best, match.score), 0);
  const floor = Math.max(SEMANTIC_FLOOR, top - SEMANTIC_SPREAD);
  const best = new Map<string, SemanticMatch>();
  for (const match of matches) {
    if (match.score < floor) continue;
    const key = `${match.sourceType}:${match.sourceId}`;
    const prior = best.get(key);
    if (!prior || match.score > prior.score) best.set(key, match);
  }
  const ids = (type: string) => [...best.values()].filter((match) => match.sourceType === type).map((match) => match.sourceId);
  const meetingIds = scope.wantMeetings ? ids('meeting') : [];
  const dictationIds = scope.wantDictations ? ids('dictation') : [];
  const captureIds = scope.captureKinds.length ? ids('capture') : [];
  if (!meetingIds.length && !dictationIds.length && !captureIds.length) return [];
  const owner = req.includeTeam ? or(ownMeeting(req.userId), teamReadableExists(req.userId)) : ownMeeting(req.userId);
  const [meetingRows, dictationRows, captureRows, excerptRows] = await Promise.all([
    meetingIds.length
      ? db.all<MeetingRow>(sql`SELECT ${MEETING_COLUMNS} FROM meetings WHERE ${and(owner, meetingFilters(req, scope), inArray(meetings.id, meetingIds))}`)
      : [],
    dictationIds.length
      ? db.all<DictationRow>(sql`SELECT ${DICTATION_COLUMNS} FROM dictations WHERE ${and(dictationWhere(req, scope), inArray(dictations.id, dictationIds))}`)
      : [],
    captureIds.length
      ? db.all<CaptureRow>(sql`SELECT ${CAPTURE_COLUMNS}, ${CAPTURE_OPENING} AS opening FROM captures WHERE ${and(captureWhere(req, scope), inArray(captures.id, captureIds))}`)
      : [],
    db
      .select({ id: embeddings.id, contentExcerpt: embeddings.contentExcerpt })
      .from(embeddings)
      .where(and(eq(embeddings.userId, req.userId), inArray(embeddings.id, [...best.values()].map((match) => match.vectorId)))),
  ]);
  const chunk = new Map(excerptRows.map((row) => [row.id, row.contentExcerpt]));
  const hits = [
    ...meetingRows.map((row) => meetingHit(row, req.userId)),
    ...dictationRows.map((row) => dictationHit(row)),
    ...captureRows.map((row) => captureHit(row)),
  ];
  return hits
    .flatMap((hit) => {
      const match = best.get(keyOf(hit));
      if (!match) return [];
      return [{ hit: { ...hit, matchedIn: ['meaning'], excerpt: clip(chunk.get(match.vectorId), EXCERPT_CHARS) ?? hit.excerpt }, score: match.score }];
    })
    .sort((a, b) => b.score - a.score || b.hit.at - a.hit.at)
    .map(({ hit }) => hit);
}

/**
 * Reciprocal rank fusion, scaled so the best possible is 1. Three lists: items with every word,
 * items close in meaning, and items with only some of the words, which count least: a strong match
 * by meaning comes before a recording that merely shares one word with the question.
 */
function fuse(lexical: SearchHit[], semantic: SearchHit[], partial: SearchHit[] = []): SearchHit[] {
  const fused = new Map<string, SearchHit>();
  const add = (list: SearchHit[], weight: number) => {
    list.forEach((hit, rank) => {
      const points = weight / (RRF_K + rank + 1);
      const prior = fused.get(keyOf(hit));
      if (!prior) {
        fused.set(keyOf(hit), { ...hit, score: points });
        return;
      }
      prior.score += points;
      prior.matchedIn = [...new Set([...prior.matchedIn, ...hit.matchedIn])];
      prior.excerpt ??= hit.excerpt;
    });
  };
  add(lexical, 1);
  add(semantic, SEMANTIC_WEIGHT);
  add(partial, PARTIAL_WEIGHT);
  const best = (1 + SEMANTIC_WEIGHT) / (RRF_K + 1);
  return [...fused.values()]
    .map((hit) => ({ ...hit, score: Math.round((hit.score / best) * 1000) / 1000 }))
    .sort((a, b) => b.score - a.score || b.at - a.at);
}

/** Lists what is in scope with no words to match: the newest, or the longest recordings of a busy range. */
async function browse(db: AppDb, req: SearchRequest, scope: Scope, opts: { substantial: boolean; offsetMs: number }): Promise<Pick<SearchResult, 'hits' | 'total' | 'byDay'>> {
  const owner = req.includeTeam ? or(ownMeeting(req.userId), teamReadableExists(req.userId)) : ownMeeting(req.userId);
  const meetingWhere = and(owner, meetingFilters(req, scope));
  const dictWhere = dictationWhere(req, scope);
  const capWhere = captureWhere(req, scope);
  // The start of what was said, for a voice note with no description. Read for the listed rows only.
  const opening = sql`substr(coalesce(nullif(${meetings.description}, ''), ${meetings.agentTranscriptMd}, (SELECT text FROM transcript_segments WHERE meeting_id = ${meetings.id} ORDER BY start_ms LIMIT 1)), 1, ${EXCERPT_CHARS * 2})`;
  const day = (column: SQL) => sql`CAST((${column} + ${opts.offsetMs}) / 86400000 AS INTEGER)`;
  const [meetingRows, dictationRows, captureRows, meetingDays, dictationDays, captureDays] = await Promise.all([
    scope.wantMeetings
      ? db.all<MeetingRow>(sql`SELECT ${MEETING_COLUMNS}, ${opening} AS opening FROM meetings WHERE ${meetingWhere}
          ORDER BY ${opts.substantial ? sql`coalesce(${meetings.durationSec}, 0) DESC,` : sql``} ${meetings.startedAt} DESC LIMIT ${req.limit}`)
      : [],
    scope.wantDictations
      ? db.all<DictationRow>(sql`SELECT ${DICTATION_COLUMNS} FROM dictations WHERE ${dictWhere}
          ORDER BY ${opts.substantial ? sql`${dictations.durationSec} DESC,` : sql``} ${dictations.createdAt} DESC LIMIT ${req.limit}`)
      : [],
    scope.captureKinds.length
      ? db.all<CaptureRow>(sql`SELECT ${CAPTURE_COLUMNS}, ${CAPTURE_OPENING} AS opening FROM captures WHERE ${capWhere} ORDER BY ${captures.createdAt} DESC LIMIT ${req.limit}`)
      : [],
    scope.wantMeetings ? (db.all<{ day: number; n: number }>(sql`SELECT ${day(sql`${meetings.startedAt}`)} AS day, count(*) AS n FROM meetings WHERE ${meetingWhere} GROUP BY 1`)) : [],
    scope.wantDictations ? (db.all<{ day: number; n: number }>(sql`SELECT ${day(sql`${dictations.createdAt}`)} AS day, count(*) AS n FROM dictations WHERE ${dictWhere} GROUP BY 1`)) : [],
    scope.captureKinds.length ? (db.all<{ day: number; n: number }>(sql`SELECT ${day(sql`${captures.createdAt}`)} AS day, count(*) AS n FROM captures WHERE ${capWhere} GROUP BY 1`)) : [],
  ]);
  const days = new Map<number, number>();
  for (const row of [...meetingDays, ...dictationDays, ...captureDays]) days.set(row.day, (days.get(row.day) ?? 0) + row.n);
  const total = [...days.values()].reduce((sum, n) => sum + n, 0);
  // A listing says one thing about each item: its summary when it has one, else how it starts.
  const hits = [
    ...meetingRows.map((row) => meetingHit(row, req.userId)),
    ...dictationRows.map((row) => dictationHit(row)),
    ...captureRows.map((row) => captureHit(row)),
  ].map((hit) => ({ ...hit, excerpt: hit.summary ?? hit.excerpt, summary: null }));
  // The longest recordings were picked across the range; they are still shown newest first.
  const picked = opts.substantial ? hits.sort((a, b) => (b.durationSec ?? 0) - (a.durationSec ?? 0) || b.at - a.at).slice(0, req.limit) : hits;
  const byDay = [...days.entries()].sort((a, b) => a[0] - b[0]).map(([d, n]) => ({ date: new Date(d * 86_400_000).toISOString().slice(0, 10), count: n }));
  return {
    hits: picked.sort((a, b) => b.at - a.at).slice(0, req.limit),
    total,
    byDay: scope.since !== undefined && total > req.limit && byDay.length <= BY_DAY_MAX_DAYS ? byDay : undefined,
  };
}

/** How far the zone is ahead of UTC right now, so a day's count is of the user's day. */
function zoneOffsetMs(now: number, timeZone: string | undefined): number {
  if (!validTimeZone(timeZone)) return 0;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(now));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(now / 1000) * 1000;
}

const number = (n: number) => n.toLocaleString('en-US');

export async function searchItems(db: AppDb, req: SearchRequest): Promise<SearchResult> {
  const now = req.now ?? Date.now();
  const parsed = parseSearchQuery(req.query, { now, timeZone: req.timeZone });
  // A filter the caller set wins; a time in the query is ignored whole when either end was given.
  const explicitTime = req.since !== undefined || req.until !== undefined;
  const kinds = [...(req.kinds ?? parsed.kinds ?? SEARCH_KINDS)];
  const scope: Scope = {
    kinds,
    captureKinds: CAPTURE_KINDS.filter((kind) => kinds.includes(kind)),
    wantMeetings: kinds.includes('meeting'),
    // Dictations are filed under no project.
    wantDictations: kinds.includes('dictation') && !req.folderId,
    since: explicitTime ? req.since : parsed.since,
    until: explicitTime ? req.until : parsed.until,
    recordingType: req.recordingType ?? parsed.recordingType,
  };
  const understood: Understood = {
    ...(parsed.terms.length || parsed.phrases.length ? { words: [...parsed.phrases.map((phrase) => `"${phrase}"`), ...parsed.terms].join(' ') } : {}),
    ...(parsed.people.length ? { people: parsed.people } : {}),
    ...(scope.since !== undefined ? { since: new Date(scope.since).toISOString() } : {}),
    ...(scope.until !== undefined ? { until: new Date(scope.until).toISOString() } : {}),
    ...(req.kinds || parsed.kinds ? { kinds } : {}),
    ...(scope.recordingType ? { recording_type: scope.recordingType } : {}),
  };

  if (isBrowse(parsed)) {
    // A plain listing is newest first. A vague ask over a busy stretch ("voice recordings last week")
    // gets the longest recordings instead: the ones with the most said, and a summary.
    const vague = req.query.trim() !== '' && scope.since !== undefined && scope.captureKinds.length === 0;
    const offsetMs = zoneOffsetMs(now, req.timeZone);
    let inScope = scope;
    let newest = await browse(db, req, inScope, { substantial: false, offsetMs });
    let widened: string | undefined;
    // "Meetings last week" in a week with none marked as a meeting: its recordings, the longest first, and say so.
    if (!newest.total && scope.recordingType && !req.recordingType) {
      inScope = { ...scope, recordingType: undefined };
      newest = await browse(db, req, inScope, { substantial: false, offsetMs });
      if (newest.total) {
        widened = `No recording in this range is ${scope.recordingType === 'meeting' ? 'marked as a meeting' : 'a voice note'}, so these are from every recording in it.`;
        delete understood.recording_type;
      }
    }
    const substantial = (vague || widened !== undefined) && newest.total > req.limit;
    const listed = substantial ? await browse(db, req, inScope, { substantial: true, offsetMs }) : newest;
    const more = listed.total - listed.hits.length;
    const cut = more <= 0
      ? undefined
      : substantial
        ? `Showing the ${listed.hits.length} longest of ${number(listed.total)} in this range, newest first. Add words to narrow it, or a shorter range.`
        : `Showing the ${listed.hits.length} newest of ${number(listed.total)}. Add words to narrow it, or set until to page back.`;
    const note = [widened, cut].filter(Boolean).join(' ');
    return { ...listed, mode: 'browse', understood, matched: 'none', ...(note ? { note } : {}) };
  }

  const strict = async (inScope: Scope, asked: ParsedQuery = parsed) => {
    const all = await wordMatches(db, req, inScope, asked, 'all', req.limit);
    // Not enough with every word: add the ones with some of them, after.
    const some = all.length < req.limit && asked.terms.length + asked.phrases.length > 1 ? await wordMatches(db, req, inScope, asked, 'any', req.limit) : [];
    const seen = new Set(all.map(({ hit }) => keyOf(hit)));
    return { all: all.map(({ hit }) => hit), partial: some.filter(({ hit }) => !seen.has(keyOf(hit))).map(({ hit }) => hit) };
  };
  // One or two words that fill the page are answered by the index, with no model call. A longer
  // question is asked by meaning too: its words are rarely the ones that were said.
  const short = parsed.terms.length + parsed.phrases.length + parsed.people.length <= SHORT_QUERY_WORDS;
  // A longer question is asked by meaning while the index is read, not after.
  const early = !short && req.semantic && (scope.wantMeetings || scope.wantDictations) ? req.semantic(parsed.text || req.query, Math.min(req.limit * 3, 50)) : undefined;
  // The model is asked once; what it found is read again if the scope widens.
  let asked: { matches: SemanticMatch[]; note?: string } | undefined;
  const meaning = async (inScope: Scope, enough: boolean): Promise<SearchHit[]> => {
    if (!(inScope.wantMeetings || inScope.wantDictations) || !req.semantic || (enough && !asked)) return [];
    asked ??= await (early ?? req.semantic(parsed.text || req.query, Math.min(req.limit * 3, 50)));
    return semanticHits(db, req, inScope, asked.matches);
  };

  let inScope = scope;
  let { all, partial } = await strict(scope);
  let semantic = await meaning(scope, short && all.length >= req.limit);
  let widened: string | undefined;
  // "Meetings about X" found nothing among meetings: look in every recording, and say so.
  if (!all.length && !partial.length && !semantic.length && scope.recordingType && !req.recordingType) {
    const wider = { ...scope, recordingType: undefined };
    ({ all, partial } = await strict(wider));
    semantic = await meaning(wider, short && all.length >= req.limit);
    if (all.length || partial.length || semantic.length) {
      widened = `Nothing matched among ${scope.recordingType === 'meeting' ? 'meetings' : 'voice notes'}, so these are from every recording.`;
      delete understood.recording_type;
      inScope = wider;
    }
  }
  // "Pricing with Stripe Connect": what follows "with" was read as a person, and nothing has it.
  // Look for it as ordinary words instead, and say so.
  let demoted: string | undefined;
  if (!all.length && !partial.length && parsed.people.length) {
    const plain: ParsedQuery = { ...parsed, people: [], terms: [...new Set([...parsed.terms, ...parsed.people.flatMap((name) => name.split(' '))])] };
    ({ all, partial } = await strict(inScope, plain));
    if (all.length || partial.length) {
      demoted = `Nothing has "${parsed.people.join('", "')}" on it as written, so ${parsed.people.length > 1 ? 'they were' : 'it was'} looked for as ordinary words.`;
      delete understood.people;
      understood.words = [...plain.phrases.map((phrase) => `"${phrase}"`), ...plain.terms].join(' ');
    }
  }
  const note = [widened, demoted, (asked as { note?: string } | undefined)?.note].filter(Boolean).join(' ');
  const fused = fuse(all, semantic, partial);
  const lexical = [...all, ...partial];
  return {
    hits: fused.slice(0, req.limit),
    mode: 'search',
    total: fused.length,
    understood,
    matched: lexical.length && semantic.length ? 'words+meaning' : lexical.length ? 'words' : semantic.length ? 'meaning' : 'none',
    ...(note ? { note } : {}),
  };
}

/**
 * The recordings a question is most likely about, best first: for reading passages out of a few
 * recordings instead of scanning every transcript line. Word matches only.
 */
export async function candidateMeetingIds(db: AppDb, userId: string, parsed: ParsedQuery, limit: number, opts: { since?: number; until?: number; where?: SQL } = {}): Promise<string[]> {
  const where = and(
    ownMeeting(userId),
    opts.where,
    opts.since === undefined ? undefined : gte(meetings.startedAt, opts.since),
    opts.until === undefined ? undefined : lte(meetings.startedAt, opts.until),
  );
  const ids: string[] = [];
  for (const mode of ['all', 'any'] as const) {
    const match = ftsMatch(parsed, mode, { owner: userId });
    if (!match) break;
    const rows = await db.all<{ id: string }>(sql`
      SELECT ${meetings.id} AS id, bm25(search_fts, ${WEIGHTS}) AS score
      ${ftsFrom('meeting', sql`meetings`, sql`${meetings.id}`)}
      WHERE search_fts MATCH ${match} AND ${where}
      ORDER BY score, ${meetings.startedAt} DESC
      LIMIT ${limit}`);
    for (const row of rows) if (!ids.includes(row.id)) ids.push(row.id);
    if (ids.length >= limit || parsed.terms.length + parsed.phrases.length < 2) break;
  }
  return ids.slice(0, limit);
}
