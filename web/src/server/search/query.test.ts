import { describe, expect, test } from 'bun:test';
import { ftsMatch, isBrowse, parseSearchQuery, validTimeZone } from './query';

// A Saturday. The week starts on Monday, so "this week" began on 2026-11-30.
const NOW = Date.parse('2026-12-05T20:00:00Z');
const read = (query: string, timeZone?: string) => {
  const parsed = parseSearchQuery(query, { now: NOW, timeZone });
  return {
    ...parsed,
    since: parsed.since === undefined ? undefined : new Date(parsed.since).toISOString(),
    until: parsed.until === undefined ? undefined : new Date(parsed.until).toISOString(),
  };
};

describe('parseSearchQuery', () => {
  test('a time and a kind with nothing to look for is a listing', () => {
    const meetings = read('look at the meetings I had last week');
    expect(meetings).toMatchObject({
      terms: [],
      since: '2026-11-23T00:00:00.000Z',
      until: '2026-11-29T23:59:59.999Z',
      kinds: ['meeting'],
      recordingType: 'meeting',
    });
    expect(isBrowse(parseSearchQuery('look at the meetings I had last week', { now: NOW }))).toBe(true);

    expect(read('look at the voice recordings I had last week')).toMatchObject({
      terms: [],
      since: '2026-11-23T00:00:00.000Z',
      kinds: ['meeting', 'dictation'],
      recordingType: 'voice_note',
    });
    expect(read('screenshots from yesterday')).toMatchObject({ terms: [], kinds: ['image'], since: '2026-12-04T00:00:00.000Z', until: '2026-12-04T23:59:59.999Z' });
    expect(read('notes in November')).toMatchObject({ terms: [], kinds: ['note'], since: '2026-11-01T00:00:00.000Z', until: '2026-11-30T23:59:59.999Z' });
    expect(read('calls on Tuesday')).toMatchObject({ terms: [], recordingType: 'meeting', since: '2026-12-01T00:00:00.000Z', until: '2026-12-01T23:59:59.999Z' });
  });

  test('the words to look for are what is left after the time, the kind and the filler', () => {
    expect(read('what did my meetings say about pricing this week')).toMatchObject({
      terms: ['pricing'],
      since: '2026-11-30T00:00:00.000Z',
      until: '2026-12-05T23:59:59.999Z',
      recordingType: 'meeting',
    });
    // The notes of a meeting are not a word to find.
    expect(read('meeting notes about onboarding')).toMatchObject({ terms: ['onboarding'], kinds: ['meeting'] });
    // Plain "recordings" asks for meetings and voice notes alike.
    const recordings = read('recordings about the launch');
    expect(recordings.terms).toEqual(['launch']);
    expect(recordings.recordingType).toBeUndefined();
  });

  test('a person named after "with" must be there; a quoted phrase stays whole', () => {
    const jake = read('what did I talk about with Jake a week ago');
    expect(jake).toMatchObject({ terms: [], people: ['jake'], since: '2026-11-25T00:00:00.000Z', until: '2026-12-01T23:59:59.999Z' });
    expect(isBrowse(parseSearchQuery('what did I talk about with Jake a week ago', { now: NOW }))).toBe(false);

    const parsed = parseSearchQuery('pricing "annual plan" with Sam Lee and Ada', { now: NOW });
    expect(parsed).toMatchObject({ terms: ['pricing'], phrases: ['annual plan'], people: ['sam lee', 'ada'] });
    expect(ftsMatch(parsed, 'all')).toBe('{title people summary notes body} : ("sam lee" AND "ada" AND "annual plan" AND "pricing")');
    expect(ftsMatch(parsed, 'any', { owner: 'u1' })).toBe(
      '{title people summary notes body} : ("sam lee" AND "ada" AND ("annual plan" OR "pricing")) AND user_id : "u1"',
    );
  });

  test('dates as written, counted ranges and fuzzy "ago"', () => {
    expect(read('2026-11-01 to 2026-11-15 roadmap')).toMatchObject({ terms: ['roadmap'], since: '2026-11-01T00:00:00.000Z', until: '2026-11-15T23:59:59.999Z' });
    expect(read('roadmap since 2026-11-01')).toMatchObject({ terms: ['roadmap'], since: '2026-11-01T00:00:00.000Z', until: undefined });
    expect(read('last 3 days')).toMatchObject({ since: '2026-12-02T00:00:00.000Z', until: '2026-12-05T20:00:00.000Z' });
    // "2 months ago" is not a day: it is the weeks around it.
    expect(read('recordings 2 months ago')).toMatchObject({ since: '2026-09-26T00:00:00.000Z', until: '2026-10-16T23:59:59.999Z' });
  });

  test('a time zone moves the days; one that is not a zone is ignored', () => {
    expect(read('yesterday', 'America/Los_Angeles')).toMatchObject({ since: '2026-12-04T08:00:00.000Z', until: '2026-12-05T07:59:59.999Z' });
    // Already Sunday in Auckland.
    expect(read('today', 'Pacific/Auckland')).toMatchObject({ since: '2026-12-05T11:00:00.000Z', until: '2026-12-06T10:59:59.999Z' });
    expect(read('yesterday', 'Not/AZone')).toMatchObject({ since: '2026-12-04T00:00:00.000Z' });
    expect(validTimeZone('Europe/Amsterdam')).toBe(true);
    expect(validTimeZone('Not/AZone')).toBe(false);
    expect(validTimeZone(undefined)).toBe(false);
  });

  test('a query that is only filler is looked for as typed', () => {
    expect(read('the who').terms).toEqual(['the', 'who']);
    expect(parseSearchQuery('', { now: NOW }).terms).toEqual([]);
  });

  test('a quote cannot break out of the match expression', () => {
    const parsed = parseSearchQuery('pricing" OR user_id : "other', { now: NOW });
    const match = ftsMatch(parsed, 'all', { owner: 'u"1' }) ?? '';
    expect(match.endsWith('AND user_id : "u""1"')).toBe(true);
    // Every word is quoted on its own; nothing typed becomes an operator or a column.
    expect(match).not.toMatch(/\bOR\b/);
    expect(match.match(/user_id :/g)).toHaveLength(1);
  });
});
