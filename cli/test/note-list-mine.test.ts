// note list --mine: filtered to this key before the limit, not after.
import { expect, test } from 'bun:test';
import { run } from '../src/main';

function api(items: Record<string, unknown>[]) {
  const seen: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    seen.push(url.pathname + url.search);
    const limit = Number(url.searchParams.get('limit') ?? 50);
    return new Response(JSON.stringify({ items: items.slice(0, limit) }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetcher, seen };
}
const note = (i: number, mine: boolean) => ({ id: `cap_${i}`, kind: 'note', title: `n${i}`, project: null, created_at: '2026-12-15T10:00:00.000Z', ...(mine ? { saved_by: 'CLI', saved_by_this_connection: true } : {}) });

test('note list --mine --limit 2 shows this key’s two newest notes even when the user wrote newer ones', async () => {
  const { fetcher } = api([note(1, false), note(2, false), note(3, true), note(4, true)]);
  let out = '';
  const code = await run(['note', 'list', '--mine', '--limit', '2', '--json'], { out: (t) => (out += t), err: () => {}, env: { EAVESY_API_KEY: 'k' }, fetch: fetcher });
  expect(code).toBe(0);
  expect((JSON.parse(out) as { id: string }[]).map((i) => i.id)).toEqual(['cap_3', 'cap_4']);
});
