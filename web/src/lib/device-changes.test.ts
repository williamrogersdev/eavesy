import { describe, expect, test } from 'bun:test';
import {
  SETTLE_MS,
  START_CURSOR,
  clipPreview,
  decodeCursor,
  encodeCursor,
  mergeChanges,
  type ChangeType,
  type FeedCursor,
  type FeedItem,
} from './device-changes';

function item(type: ChangeType, id: string, updatedAt: number): FeedItem {
  return {
    type,
    id,
    clientId: null,
    kind: type === 'session' ? 'recording' : 'note',
    title: id,
    preview: null,
    contentType: null,
    bytes: null,
    durationSec: null,
    createdAt: 1,
    updatedAt,
    deletedAt: null,
    hasThumb: false,
    deviceName: null,
    thisDevice: false,
    source: null,
    meeting: false,
  };
}

/** What the two queries would return: rows after each table's position, at most `limit` each. */
function pageFrom(
  all: { sessions: FeedItem[]; captures: FeedItem[] },
  cursor: FeedCursor,
  limit: number,
) {
  const after = (rows: FeedItem[], position: FeedCursor['session']) =>
    rows
      .filter((r) => !position || r.updatedAt > position.updatedAt || (r.updatedAt === position.updatedAt && r.id > position.id))
      .sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1))
      .slice(0, limit);
  return mergeChanges({
    sessions: after(all.sessions, cursor.session),
    captures: after(all.captures, cursor.capture),
    cursor,
    limit,
  });
}

function drain(all: { sessions: FeedItem[]; captures: FeedItem[] }, limit: number) {
  const seen: string[] = [];
  let cursor = START_CURSOR;
  for (let guard = 0; guard < 50; guard++) {
    const page = pageFrom(all, decodeCursor(encodeCursor(cursor)), limit);
    seen.push(...page.items.map((i) => `${i.type}:${i.id}`));
    cursor = page.cursor;
    if (!page.more) return seen;
  }
  throw new Error('feed did not end');
}

describe('cursor', () => {
  test('round-trips both positions', () => {
    const cursor: FeedCursor = { session: { updatedAt: 1_700_000_000_123, id: 'mtg_abc' }, capture: { updatedAt: 5, id: 'cap_é' } };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  test('is URL-safe', () => {
    const encoded = encodeCursor({ session: { updatedAt: 1, id: '??>>' }, capture: null });
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test('a missing cursor, or one nobody can read, starts from the beginning', () => {
    expect(decodeCursor(undefined)).toEqual(START_CURSOR);
    expect(decodeCursor(null)).toEqual(START_CURSOR);
    expect(decodeCursor('')).toEqual(START_CURSOR);
    expect(decodeCursor('not a cursor!!')).toEqual(START_CURSOR);
    expect(decodeCursor('e30')).toEqual(START_CURSOR); // {}
    expect(decodeCursor(btoa('[1,2]'))).toEqual(START_CURSOR);
    expect(decodeCursor(btoa('null'))).toEqual(START_CURSOR);
    expect(decodeCursor('a'.repeat(5_000))).toEqual(START_CURSOR);
  });

  test('a position that is not a (time, id) pair is dropped, the other kept', () => {
    const raw = btoa(JSON.stringify({ s: ['x', 'id'], c: [7, 'cap_1'] }));
    expect(decodeCursor(raw)).toEqual({ session: null, capture: { updatedAt: 7, id: 'cap_1' } });
    expect(decodeCursor(btoa(JSON.stringify({ s: [-1, 'id'], c: [1.5, 'id'] })))).toEqual(START_CURSOR);
  });
});

describe('merging the two tables', () => {
  test('a position stops short of rows changed in the last moments, which are served again', () => {
    const now = 1_000_000;
    const first = mergeChanges({
      sessions: [item('session', 's1', now - SETTLE_MS - 1), item('session', 's2', now - 10)],
      captures: [item('capture', 'c1', now - 20)],
      cursor: START_CURSOR,
      limit: 10,
      now,
    });
    expect(first.items.map((i) => i.id)).toEqual(['s1', 'c1', 's2']);
    expect(first.cursor).toEqual({ session: { updatedAt: now - SETTLE_MS - 1, id: 's1' }, capture: null });
    expect(first.more).toBe(false);
  });

  test('a full page of rows too new to move past is not followed by more', () => {
    const now = 1_000_000;
    const cursor: FeedCursor = { session: null, capture: { updatedAt: 5, id: 'c0' } };
    const page = mergeChanges({
      sessions: [],
      captures: [item('capture', 'c1', now - 3), item('capture', 'c2', now - 2)],
      cursor,
      limit: 2,
      now,
    });
    expect(page.items).toHaveLength(2);
    expect(page.cursor).toEqual(cursor);
    expect(page.more).toBe(false);
  });

  test('nothing at all is an empty page that is not followed by more', () => {
    const page = mergeChanges({ sessions: [], captures: [], cursor: START_CURSOR, limit: 10 });
    expect(page).toEqual({ items: [], cursor: START_CURSOR, more: false });
  });

  test('an empty page keeps the positions it was given', () => {
    const cursor: FeedCursor = { session: { updatedAt: 9, id: 's' }, capture: { updatedAt: 4, id: 'c' } };
    expect(mergeChanges({ sessions: [], captures: [], cursor, limit: 10 }).cursor).toEqual(cursor);
  });

  test('rows of both tables interleave by change time', () => {
    const page = mergeChanges({
      sessions: [item('session', 's1', 10), item('session', 's2', 30)],
      captures: [item('capture', 'c1', 20), item('capture', 'c2', 40)],
      cursor: START_CURSOR,
      limit: 10,
    });
    expect(page.items.map((i) => i.id)).toEqual(['s1', 'c1', 's2', 'c2']);
    expect(page.cursor).toEqual({ session: { updatedAt: 30, id: 's2' }, capture: { updatedAt: 40, id: 'c2' } });
    expect(page.more).toBe(false);
  });

  test('the same change time breaks by type, then id', () => {
    const page = mergeChanges({
      sessions: [item('session', 'a', 5), item('session', 'b', 5)],
      captures: [item('capture', 'z', 5)],
      cursor: START_CURSOR,
      limit: 10,
    });
    expect(page.items.map((i) => `${i.type}:${i.id}`)).toEqual(['capture:z', 'session:a', 'session:b']);
  });

  test('a short page advances each table only as far as it got', () => {
    const page = mergeChanges({
      sessions: [item('session', 's1', 10), item('session', 's2', 11), item('session', 's3', 12)],
      captures: [item('capture', 'c1', 50)],
      cursor: START_CURSOR,
      limit: 3,
    });
    expect(page.items.map((i) => i.id)).toEqual(['s1', 's2', 's3']);
    // The capture was not returned, so its position stays at the start.
    expect(page.cursor).toEqual({ session: { updatedAt: 12, id: 's3' }, capture: null });
    expect(page.more).toBe(true);
  });

  test('more is set when rows were left over', () => {
    const page = mergeChanges({
      sessions: [item('session', 's1', 1), item('session', 's2', 2)],
      captures: [item('capture', 'c1', 3)],
      cursor: START_CURSOR,
      limit: 2,
    });
    expect(page.items).toHaveLength(2);
    expect(page.more).toBe(true);
  });

  test('more is set when a query came back full, even if every row was kept', () => {
    const page = mergeChanges({
      sessions: [item('session', 's1', 1), item('session', 's2', 2)],
      captures: [],
      cursor: START_CURSOR,
      limit: 2,
    });
    expect(page.items).toHaveLength(2);
    expect(page.more).toBe(true);
  });

  test('more is clear when both queries came back short', () => {
    const page = mergeChanges({
      sessions: [item('session', 's1', 1)],
      captures: [item('capture', 'c1', 2)],
      cursor: START_CURSOR,
      limit: 5,
    });
    expect(page.more).toBe(false);
  });
});

describe('paging through a whole feed', () => {
  test('ties on one change time across a page boundary lose and repeat nothing', () => {
    const all = {
      sessions: [item('session', 'a', 10), item('session', 'b', 10), item('session', 'c', 10), item('session', 'd', 10)],
      captures: [item('capture', 'x', 10), item('capture', 'y', 10)],
    };
    for (const limit of [1, 2, 3, 4, 5, 6, 7]) {
      const seen = drain(all, limit);
      expect(seen.toSorted()).toEqual(['capture:x', 'capture:y', 'session:a', 'session:b', 'session:c', 'session:d']);
    }
  });

  test('interleaved tables come out oldest change first, once each', () => {
    const all = {
      sessions: Array.from({ length: 7 }, (_, i) => item('session', `s${i}`, 100 + i * 3)),
      captures: Array.from({ length: 6 }, (_, i) => item('capture', `c${i}`, 101 + i * 4)),
    };
    const expected = [...all.sessions, ...all.captures]
      // s3 and c2 change at the same moment: captures come first.
      .sort((a, b) => a.updatedAt - b.updatedAt || (a.type === b.type ? 0 : a.type === 'capture' ? -1 : 1))
      .map((i) => `${i.type}:${i.id}`);
    for (const limit of [1, 2, 3, 5, 13, 20]) expect(drain(all, limit)).toEqual(expected);
  });

  test('a garbage cursor pages from the beginning', () => {
    const all = { sessions: [item('session', 's', 1)], captures: [item('capture', 'c', 2)] };
    const page = pageFrom(all, decodeCursor('%%%'), 10);
    expect(page.items.map((i) => i.id)).toEqual(['s', 'c']);
  });
});

describe('preview', () => {
  test('is cut to 300 characters', () => {
    expect(clipPreview('x'.repeat(500))).toHaveLength(300);
    expect(clipPreview('short')).toBe('short');
  });

  test('is null when there is no text', () => {
    expect(clipPreview(null)).toBeNull();
    expect(clipPreview('')).toBeNull();
  });

  test('never ends on half of an emoji', () => {
    const text = 'x'.repeat(299) + '😀' + 'tail';
    const clipped = clipPreview(text)!;
    expect(clipped).toBe('x'.repeat(299));
    expect(() => encodeURIComponent(clipped)).not.toThrow();
  });
});
