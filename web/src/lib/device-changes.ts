/**
 * The device change feed (`GET /api/devices/changes`): recordings (meetings)
 * and device-shared captures in one stream, oldest change first. Everything
 * here is pure so the cursor and the merge are tested without a database.
 *
 * Each table is read in `(updated_at, id)` order, so the cursor holds one such
 * position per table. A page takes up to `limit` rows from each table after its
 * position, merges the two lists, keeps the first `limit`, and moves each
 * table's position to the last of its own rows that was kept.
 */

export type ChangeType = 'session' | 'capture';

/** The last row of a table that a client has been given. */
export interface TablePosition {
  updatedAt: number;
  id: string;
}

export interface FeedCursor {
  session: TablePosition | null;
  capture: TablePosition | null;
}

export const START_CURSOR: FeedCursor = { session: null, capture: null };

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 200;
export const PREVIEW_MAX_CHARS = 300;
/**
 * A write stamps its row before it commits, so a row can turn up just behind
 * one a client was already given. A position therefore never moves closer to
 * now than this: rows newer than it are served, and served again on the next
 * read. Clients replace what they hold by id, so a repeat costs nothing.
 */
export const SETTLE_MS = 5_000;

export interface FeedItem {
  type: ChangeType;
  id: string;
  clientId: string | null;
  kind: 'recording' | 'note' | 'photo' | 'screenshot';
  title: string;
  preview: string | null;
  contentType: string | null;
  bytes: number | null;
  durationSec: number | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  hasThumb: boolean;
  deviceName: string | null;
  thisDevice: boolean;
  /** Where it was made: the row's own `source` (desktop, web, ios, bot, ...). */
  source: string | null;
  /**
   * A recording made as a meeting: started as one on a device, linked to a
   * calendar event, or taken by the meeting bot. False for a voice note and
   * for every capture.
   */
  meeting: boolean;
}

const TYPE_ORDER: Record<ChangeType, number> = { capture: 0, session: 1 };

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function validPosition(value: unknown): TablePosition | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const updatedAt: unknown = value[0];
  const id: unknown = value[1];
  if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0) return null;
  if (typeof id !== 'string' || id.length > 100) return null;
  return { updatedAt, id };
}

export function encodeCursor(cursor: FeedCursor): string {
  const json = JSON.stringify({
    s: cursor.session && [cursor.session.updatedAt, cursor.session.id],
    c: cursor.capture && [cursor.capture.updatedAt, cursor.capture.id],
  });
  let binary = '';
  for (const byte of bytesOf(json)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** A missing or unreadable cursor means "from the beginning". */
export function decodeCursor(value: string | null | undefined): FeedCursor {
  if (!value || value.length > 1_000) return START_CURSOR;
  try {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
    const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
    if (typeof parsed !== 'object' || parsed === null) return START_CURSOR;
    const { s, c } = parsed as { s?: unknown; c?: unknown };
    return { session: validPosition(s), capture: validPosition(c) };
  } catch {
    return START_CURSOR;
  }
}

function compare(a: FeedItem, b: FeedItem): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
  if (a.type !== b.type) return TYPE_ORDER[a.type] - TYPE_ORDER[b.type];
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * `sessions` and `captures` are each the (at most `limit`) rows after the
 * cursor's position for that table, already in `(updatedAt, id)` order.
 */
export function mergeChanges(
  args: { sessions: FeedItem[]; captures: FeedItem[]; cursor: FeedCursor; limit: number; now?: number },
): { items: FeedItem[]; cursor: FeedCursor; more: boolean } {
  const { sessions, captures, limit } = args;
  const merged = [...sessions, ...captures].sort(compare);
  const items = merged.slice(0, limit);
  const settled = args.now === undefined ? Infinity : args.now - SETTLE_MS;
  const last = (type: ChangeType): TablePosition | null => {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].type === type && items[i].updatedAt <= settled) return { updatedAt: items[i].updatedAt, id: items[i].id };
    }
    return null;
  };
  const session = last('session');
  const capture = last('capture');
  const cursor: FeedCursor = {
    session: session ?? args.cursor.session,
    capture: capture ?? args.cursor.capture,
  };
  // A query that came back full may have more behind it, even when all of it was kept.
  // When no position moved, asking again would only return this page: the rest is
  // read once these rows have settled.
  const more =
    (session !== null || capture !== null) &&
    (merged.length > limit || sessions.length >= limit || captures.length >= limit);
  return { items, cursor, more };
}

export function clipPreview(text: string | null | undefined): string | null {
  if (!text) return null;
  if (text.length <= PREVIEW_MAX_CHARS) return text;
  // Never end on half of a surrogate pair: a client's JSON decoder rejects it.
  const end = /[\ud800-\udbff]/.test(text[PREVIEW_MAX_CHARS - 1]) ? PREVIEW_MAX_CHARS - 1 : PREVIEW_MAX_CHARS;
  return text.slice(0, end);
}
