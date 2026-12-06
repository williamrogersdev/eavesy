export type SearchKind = 'meeting' | 'dictation' | 'capture';
export type KindFilter = 'all' | SearchKind;

/**
 * Narrows search results to one kind. The choice is only offered while the
 * results mix kinds; otherwise everything shows, whatever was picked.
 */
export function narrowByKind<T extends { kind: SearchKind }>(items: T[], kind: KindFilter) {
  const counts: Record<KindFilter, number> = { all: items.length, meeting: 0, dictation: 0, capture: 0 };
  for (const item of items) counts[item.kind] += 1;
  const mixed = [counts.meeting, counts.dictation, counts.capture].filter((n) => n > 0).length > 1;
  const shown = mixed && kind !== 'all' && counts[kind] > 0 ? items.filter((item) => item.kind === kind) : items;
  return { counts, mixed, shown };
}
