/**
 * Reads a search query the way a person means it: "meetings last week" is a kind and a week, not three
 * words to look for. Pure, so the same rules run in every surface and in tests. English only; a query
 * in another language keeps all its words and is matched as written.
 *
 * No imports: the MCP Worker bundles this file.
 */

export const SEARCH_KINDS = ['meeting', 'dictation', 'note', 'image', 'video', 'audio'] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

/**
 * A recording is one kind ("meeting") in storage, but people ask for two things: meetings, and the
 * short things they said to themselves. `recordingTypeOf` in `library.ts` tells them apart.
 */
export type RecordingType = 'meeting' | 'voice_note';

export interface ParsedQuery {
  /** Words to look for, lowercased, in the order typed, without time, kind and filler words. */
  terms: string[];
  /** Phrases typed in double quotes, to match word for word. */
  phrases: string[];
  /** Names after "with": words every match must have. */
  people: string[];
  /** Inclusive range in epoch ms, when the query named a time. */
  since?: number;
  until?: number;
  /** The time words as typed ("last week"), for telling the caller what was understood. */
  timeLabel?: string;
  kinds?: SearchKind[];
  recordingType?: RecordingType;
  /** The query without its time and kind words, for matching by meaning. */
  text: string;
}

const MAX_TERMS = 12;

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_PATTERN = '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)';
const COUNT_PATTERN = '(\\d{1,3}|an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|a couple of|a couple|couple of|couple|a few|few|several)';
const COUNTS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12,
  couple: 2, 'a couple': 2, 'couple of': 2, 'a couple of': 2, few: 3, 'a few': 3, several: 4,
};

/**
 * Words that carry no topic in a question to a note-taker. Time words that stand alone ("last",
 * "week") are here too: when they form a phrase the time rules have already taken them.
 */
const FILLER = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'of', 'in', 'on', 'at', 'to', 'for', 'from', 'by', 'with', 'about', 'into', 'over', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'am', 'it', 'its', 'this', 'that', 'these', 'those', 'i', 'me', 'my', 'mine', 'we', 'us',
  'our', 'you', 'your', 'he', 'she', 'they', 'them', 'their', 'his', 'her', 'do', 'did', 'does', 'done', 'have', 'has', 'had',
  'what', 'when', 'where', 'which', 'who', 'whom', 'why', 'how', 'can', 'could', 'would', 'should', 'will', 'may', 'might',
  'any', 'anything', 'all', 'everything', 'some', 'something', 'there', 'here', 'not', 'no', 'so', 'if', 'then', 'than', 'just',
  'like', 'also', 'please', 'look', 'looking', 'find', 'show', 'tell', 'give', 'get', 'list', 'search', 'see', 'check', 'pull',
  'summarize', 'summarise', 'summary', 'summaries', 'recap', 'talk', 'talked', 'talking', 'say', 'said', 'says', 'saying',
  'discuss', 'discussed', 'discussing', 'mention', 'mentioned', 'speak', 'spoke', 'happened', 'up', 'out', 'went', 'go',
  'going', 'made', 'make', 'thing', 'things', 'stuff', 'ones', 'during', 'across', 'within', 'around', 'recent', 'recently',
  'latest', 'lately', 'eavesy', 'library', 'ago', 'last', 'past', 'week', 'weeks', 'day', 'days', 'month', 'months', 'year',
  'years', 'today', 'yesterday', 'im', 'ive', 'id', 'whats', 'between', 'through', 'throughout', 'every', 'each',
  // "meeting notes about onboarding": the notes of a meeting are not a word to look for.
  'note', 'notes',
]);

interface Zoned {
  /** Calendar date in the zone. */
  y: number;
  m: number;
  d: number;
  /** 0 is Sunday. */
  weekday: number;
}

/** Whether `Intl` knows the zone. A zone it doesn't know reads as UTC. */
export function validTimeZone(timeZone: string | undefined): timeZone is string {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function zonedParts(ms: number, timeZone: string): Zoned & { h: number; min: number; s: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    weekday: 'short',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '0';
  return {
    y: Number(get('year')),
    m: Number(get('month')),
    d: Number(get('day')),
    h: Number(get('hour')),
    min: Number(get('minute')),
    s: Number(get('second')),
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday')),
  };
}

/** The instant a calendar day starts in the zone. `d` may run past the month's end, or below 1. */
function dayStart(y: number, m: number, d: number, timeZone: string): number {
  const wall = Date.UTC(y, m - 1, d);
  const offsetAt = (ms: number) => {
    const p = zonedParts(ms, timeZone);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - ms;
  };
  // The offset at the guess, then at the answer: they differ only across a clock change.
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first);
}

function countOf(text: string): number {
  const value = text.trim();
  return /^\d+$/.test(value) ? Number(value) : COUNTS[value] ?? 1;
}

function monthIndex(name: string): number {
  return MONTHS.findIndex((month) => month.startsWith(name.slice(0, 3)));
}

interface TimeRule {
  pattern: RegExp;
  range(match: RegExpExecArray, today: Zoned, at: (dayOffset: number) => number, timeZone: string, now: number): { since?: number; until?: number } | null;
}

/** Monday starts the week. */
const daysSinceMonday = (today: Zoned) => (today.weekday + 6) % 7;

/**
 * Tried in order, so a longer phrase wins over a word inside it. `at(n)` is the start of the day
 * `n` days from today in the user's zone; a range ends a millisecond before the next day starts.
 */
const TIME_RULES: TimeRule[] = [
  {
    // "between 2026-11-01 and 2026-11-15", "from 2026-11-01 to 2026-11-15", "2026-11-01 to 2026-11-15"
    pattern: /\b(?:(?:between|from)\s+)?(\d{4})-(\d{2})-(\d{2})\s+(?:and|to|until|through|-|–)\s+(\d{4})-(\d{2})-(\d{2})\b/,
    range: (m, _today, _at, tz) => ({
      since: dayStart(Number(m[1]), Number(m[2]), Number(m[3]), tz),
      until: dayStart(Number(m[4]), Number(m[5]), Number(m[6]) + 1, tz) - 1,
    }),
  },
  {
    pattern: /\b(?:since|after|from)\s+(\d{4})-(\d{2})-(\d{2})\b/,
    range: (m, _today, _at, tz) => ({ since: dayStart(Number(m[1]), Number(m[2]), Number(m[3]), tz) }),
  },
  {
    pattern: /\b(?:before|until|up to)\s+(\d{4})-(\d{2})-(\d{2})\b/,
    range: (m, _today, _at, tz) => ({ until: dayStart(Number(m[1]), Number(m[2]), Number(m[3]) + 1, tz) - 1 }),
  },
  {
    pattern: /\b(?:on\s+)?(\d{4})-(\d{2})-(\d{2})\b/,
    range: (m, _today, _at, tz) => ({
      since: dayStart(Number(m[1]), Number(m[2]), Number(m[3]), tz),
      until: dayStart(Number(m[1]), Number(m[2]), Number(m[3]) + 1, tz) - 1,
    }),
  },
  {
    // "in the last 3 days", "past two weeks", "last 2 months": up to now.
    pattern: new RegExp(`\\b(?:(?:in|over|during|for|from|within)\\s+)?(?:the\\s+)?(?:last|past|previous)\\s+${COUNT_PATTERN}\\s+(day|week|month|year)s?\\b`),
    range: (m, _today, at, _tz, now) => {
      const n = countOf(m[1]);
      const days = m[2] === 'day' ? n : m[2] === 'week' ? n * 7 : m[2] === 'month' ? n * 30 : n * 365;
      return { since: at(-days), until: now };
    },
  },
  {
    // "3 days ago", "a week ago", "a couple of months ago": around then, since nobody counts exactly.
    pattern: new RegExp(`\\b(?:(?:about|around|roughly|some)\\s+)?${COUNT_PATTERN}\\s+(day|week|month|year)s?\\s+ago\\b`),
    range: (m, _today, at) => {
      const n = countOf(m[1]);
      if (m[2] === 'day') return n <= 2 ? { since: at(-n), until: at(-n + 1) - 1 } : { since: at(-n - 1), until: at(-n + 2) - 1 };
      if (m[2] === 'week') return { since: at(-n * 7 - 3), until: at(-n * 7 + 4) - 1 };
      if (m[2] === 'month') return { since: at(-n * 30 - 10), until: at(-n * 30 + 11) - 1 };
      return { since: at(-n * 365 - 45), until: at(-n * 365 + 46) - 1 };
    },
  },
  {
    pattern: /\b(?:the\s+)?day before yesterday\b/,
    range: (_m, _today, at) => ({ since: at(-2), until: at(-1) - 1 }),
  },
  {
    pattern: /\b(?:(?:earlier|so far|from)\s+)?(?:today|this (?:morning|afternoon|evening)|tonight)\b/,
    range: (_m, _today, at) => ({ since: at(0), until: at(1) - 1 }),
  },
  {
    pattern: /\b(?:(?:from|since)\s+)?(?:yesterday(?:\s+(?:morning|afternoon|evening))?|last night)\b/,
    range: (_m, _today, at) => ({ since: at(-1), until: at(0) - 1 }),
  },
  {
    pattern: /\b(?:(?:earlier|so far|from|in|during)\s+)?this week\b/,
    range: (_m, today, at) => ({ since: at(-daysSinceMonday(today)), until: at(1) - 1 }),
  },
  {
    // The week before this one, Monday to Sunday.
    pattern: /\b(?:(?:from|in|during|over)\s+)?(?:the\s+)?(?:last|previous) week\b/,
    range: (_m, today, at) => ({ since: at(-daysSinceMonday(today) - 7), until: at(-daysSinceMonday(today)) - 1 }),
  },
  {
    // "the past week" is the seven days up to now.
    pattern: /\b(?:(?:from|in|during|over)\s+)?(?:the\s+)?past week\b/,
    range: (_m, _today, at, _tz, now) => ({ since: at(-7), until: now }),
  },
  {
    pattern: /\b(?:(?:earlier|so far|from|in|during)\s+)?this month\b/,
    range: (_m, today, at) => ({ since: at(1 - today.d), until: at(1) - 1 }),
  },
  {
    pattern: /\b(?:(?:from|in|during|over)\s+)?(?:the\s+)?(?:last|previous) month\b/,
    range: (_m, today, _at, tz) => ({ since: dayStart(today.y, today.m - 1, 1, tz), until: dayStart(today.y, today.m, 1, tz) - 1 }),
  },
  {
    pattern: /\b(?:(?:from|in|during|over)\s+)?(?:the\s+)?past month\b/,
    range: (_m, _today, at, _tz, now) => ({ since: at(-30), until: now }),
  },
  {
    pattern: /\b(?:(?:earlier|so far|from|in|during)\s+)?this year\b/,
    range: (_m, today, at, tz) => ({ since: dayStart(today.y, 1, 1, tz), until: at(1) - 1 }),
  },
  {
    pattern: /\b(?:(?:from|in|during|over)\s+)?(?:the\s+)?(?:last|previous) year\b/,
    range: (_m, today, _at, tz) => ({ since: dayStart(today.y - 1, 1, 1, tz), until: dayStart(today.y, 1, 1, tz) - 1 }),
  },
  {
    // "on Monday", "last Friday", "this Tuesday": the most recent one. A bare weekday is left as a
    // word, since "Friday planning" is a title.
    pattern: new RegExp(`\\b(on|last|this|this past)\\s+(${WEEKDAYS.join('|')})\\b`),
    range: (m, today, at) => {
      const back = (today.weekday - WEEKDAYS.indexOf(m[2]) + 7) % 7;
      // "last Friday" said on a Friday means a week ago, not today.
      const days = back === 0 && m[1] !== 'on' && m[1] !== 'this' ? 7 : back;
      return { since: at(-days), until: at(-days + 1) - 1 };
    },
  },
  {
    // "in November", "November 2026", "during nov 2025". A bare month name is left as a word
    // ("may" above all).
    pattern: new RegExp(`\\b(?:(?:in|during|from|for|last)\\s+${MONTH_PATTERN}(?:\\s+(\\d{4}))?|${MONTH_PATTERN}\\s+(\\d{4}))\\b`),
    range: (m, today, _at, tz) => {
      const month = monthIndex(m[1] ?? m[3]);
      if (month < 0) return null;
      const named = m[2] ?? m[4];
      // Without a year: the most recent such month, this one included.
      const year = named ? Number(named) : month + 1 > today.m ? today.y - 1 : today.y;
      return { since: dayStart(year, month + 1, 1, tz), until: dayStart(year, month + 2, 1, tz) - 1 };
    },
  },
];

interface KindRule {
  pattern: RegExp;
  kinds: SearchKind[];
  recordingType?: RecordingType;
}

/**
 * Words that name a kind of item rather than a topic. Only the general words: "standup" and
 * "interview" stay as words to look for, since they are usually in the title.
 */
const KIND_RULES: KindRule[] = [
  { pattern: /\b(?:voice[- ]?(?:recordings?|notes?|memos?|clips?)|dictations?|memos?)\b/g, kinds: ['meeting', 'dictation'], recordingType: 'voice_note' },
  { pattern: /\bscreen[- ]?recordings?\b/g, kinds: ['video'] },
  { pattern: /\b(?:meetings?|calls?|conversations?|convos?)\b/g, kinds: ['meeting'], recordingType: 'meeting' },
  { pattern: /\brecordings?\b/g, kinds: ['meeting', 'dictation'] },
  { pattern: /\b(?:screen[- ]?(?:shots?|captures?|grabs?)|images?|pictures?|photos?|pics?)\b/g, kinds: ['image'] },
  { pattern: /\bvideos?\b/g, kinds: ['video'] },
  { pattern: /\baudio (?:clips?|files?)\b/g, kinds: ['audio'] },
];
/** "notes" names the kind only when no recording was named: "meeting notes" are about a meeting. */
const NOTE_RULE = /\b(?:(?:written|typed)\s+)?notes?\b/g;

const NAME = "\\p{Lu}[\\p{L}'’-]+";
const PEOPLE_PATTERN = new RegExp(`\\b[Ww]ith\\s+(${NAME}(?:\\s+${NAME})*(?:\\s*(?:,|,?\\s+and|&)\\s*${NAME}(?:\\s+${NAME})*)*)`, 'u');

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function parseSearchQuery(query: string, opts: { now?: number; timeZone?: string } = {}): ParsedQuery {
  const now = opts.now ?? Date.now();
  const timeZone = validTimeZone(opts.timeZone) ? opts.timeZone : 'UTC';
  const today = zonedParts(now, timeZone);
  const at = (dayOffset: number) => dayStart(today.y, today.m, today.d + dayOffset, timeZone);

  let rest = query.replace(/\s+/g, ' ').trim();
  const parsed: ParsedQuery = { terms: [], phrases: [], people: [], text: '' };

  // Quoted phrases first: nothing inside one is a time or a kind.
  rest = rest.replace(/["“]([^"”]{2,200})["”]/gu, (_all, phrase: string) => {
    const kept = words(phrase).join(' ');
    if (kept) parsed.phrases.push(kept);
    return ' ';
  });

  // Names, read before case is folded. They stay in the text for matching by meaning.
  const people = PEOPLE_PATTERN.exec(rest);
  if (people) {
    for (const name of people[1].split(/\s*(?:,|\band\b|&)\s*/u)) {
      const folded = words(name).filter((word) => !FILLER.has(word) && !WEEKDAYS.includes(word));
      if (folded.length) parsed.people.push(folded.join(' '));
    }
  }

  let lower = rest.toLowerCase();
  for (const rule of TIME_RULES) {
    const match = rule.pattern.exec(lower);
    if (!match) continue;
    const range = rule.range(match, today, at, timeZone, now);
    if (!range) continue;
    parsed.since = range.since;
    parsed.until = range.until;
    parsed.timeLabel = match[0].trim();
    lower = `${lower.slice(0, match.index)} ${lower.slice(match.index + match[0].length)}`;
    break;
  }

  const kinds = new Set<SearchKind>();
  // Which recordings were named: "meetings and voice notes", or plain "recordings", asks for all of them.
  const recordingTypes = new Set<RecordingType | 'any'>();
  for (const rule of KIND_RULES) {
    lower = lower.replace(rule.pattern, () => {
      for (const kind of rule.kinds) kinds.add(kind);
      if (rule.kinds.includes('meeting')) recordingTypes.add(rule.recordingType ?? 'any');
      return ' ';
    });
  }
  const [onlyType] = recordingTypes;
  if (recordingTypes.size === 1 && onlyType !== 'any') parsed.recordingType = onlyType;
  if (!kinds.has('meeting')) {
    lower = lower.replace(NOTE_RULE, () => {
      kinds.add('note');
      return ' ';
    });
  }
  if (kinds.size) parsed.kinds = SEARCH_KINDS.filter((kind) => kinds.has(kind));

  parsed.text = lower.replace(/\s+/g, ' ').trim();
  const personWords = new Set(parsed.people.flatMap((name) => name.split(' ')));
  const all = [...new Set(words(lower))];
  const meaningful = all.filter((word) => !FILLER.has(word) && !personWords.has(word) && (word.length > 1 || /\d/.test(word)));
  // A query that is only filler ("the who") and names no time, kind or person is looked for as typed.
  const nothingElse = !parsed.timeLabel && !parsed.kinds && !parsed.people.length && !parsed.phrases.length;
  parsed.terms = (meaningful.length || !nothingElse ? meaningful : all.filter((word) => !personWords.has(word))).slice(0, MAX_TERMS);
  return parsed;
}

/** True when the query names what to list (a time, a kind) and nothing to look for. */
export function isBrowse(parsed: ParsedQuery): boolean {
  return !parsed.terms.length && !parsed.phrases.length && !parsed.people.length;
}

const quote = (text: string) => `"${text.replace(/"/g, '""')}"`;

/**
 * The FTS5 MATCH expression for a parsed query. `all`: every word, phrase and name must be there.
 * `any`: every name, and at least one of the words. Null when there is nothing to match.
 * With `owner`, only that user's rows are ranked. `notes: false` leaves the user's own notes out.
 */
export function ftsMatch(
  parsed: Pick<ParsedQuery, 'terms' | 'phrases' | 'people'>,
  mode: 'all' | 'any',
  opts: { owner?: string; notes?: boolean } = {},
): string | null {
  const must = parsed.people.map(quote);
  const may = [...parsed.phrases, ...parsed.terms].map(quote);
  if (!must.length && !may.length) return null;
  const parts = [...must];
  if (may.length) parts.push(mode === 'all' || may.length === 1 ? may.join(' AND ') : `(${may.join(' OR ')})`);
  const text = `{${opts.notes === false ? 'title people summary body' : 'title people summary notes body'}} : (${parts.join(' AND ')})`;
  return opts.owner ? `${text} AND user_id : ${quote(opts.owner)}` : text;
}
