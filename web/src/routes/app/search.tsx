import { createFileRoute } from '@tanstack/react-router';
import { Link } from '@/components/ui/app-link';
import { useCallback, useEffect, useState } from 'react';
import { AudioLines, Check, Copy, Image, Layers, Loader2, Search, Users, type LucideIcon } from 'lucide-react';
import { Chip } from '@/components/launcher/ui';
import { AppAlert, AppEmptyState, AppPage, AppPageHeader, appButton } from '@/components/ui/app-page';
import { isRecord } from '@/lib/json';
import { narrowByKind, type KindFilter } from '@/lib/search/kind-filter';

export const Route = createFileRoute('/app/search')({
  validateSearch: (search: Record<string, unknown>): { q?: string } =>
    typeof search.q === 'string' && search.q ? { q: search.q } : {},
  component: SearchPage,
});

function SearchPage() {
  const { q: urlQuery } = Route.useSearch();
  const [q, setQ] = useState(urlQuery ?? '');
  const [items, setItems] = useState<SearchItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);
  const [kind, setKind] = useState<KindFilter>('all');

  const runQuery = useCallback(async (query: string) => {
    const normalized = query.trim();
    if (!normalized) {
      setItems([]);
      setNote(null);
      setHasSearched(false);
      return;
    }
    setLoading(true);
    setHasSearched(true);
    setKind('all');
    setError(null);
    try {
      // The browser's zone, so "yesterday" and "last week" are the user's own days.
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const r = await fetch(`/api/search?q=${encodeURIComponent(normalized)}&limit=20${tz ? `&tz=${encodeURIComponent(tz)}` : ''}`);
      if (!r.ok) throw new Error(`Search failed (${r.status})`);
      const body: unknown = await r.json();
      setItems(parseSearchItems(body));
      setNote(isRecord(body) && typeof body.note === 'string' ? body.note : null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  // The top bar's search lands here with ?q=, also while this page is already open.
  useEffect(() => {
    setQ(urlQuery ?? '');
    void runQuery(urlQuery ?? '');
  }, [urlQuery, runQuery]);

  const { counts, mixed, shown } = narrowByKind(items, kind);

  const run = (e: React.FormEvent) => {
    e.preventDefault();
    void runQuery(q);
  };

  return (
    <AppPage width="compact">
      <AppPageHeader title="Search" />

      <form onSubmit={run} role="search" className="relative">
        <label htmlFor="semantic-search" className="sr-only">Search recordings, dictations, notes and captures</label>
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ev-ink-2" />
        <input
          id="semantic-search"
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="What did Sarah say about the launch in May?"
          autoFocus
          className="h-10 w-full rounded-[var(--ev-r-ctl)] border border-ev-line bg-ev-paper pl-9 pr-9 text-sm outline-none focus:border-ev-coat focus:shadow-[var(--ev-focus)]"
        />
        {loading ? (
          <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-ev-ink-2" />
        ) : null}
      </form>

      {mixed ? (
        <div role="group" aria-label="Show" className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {KIND_FILTERS.map((f) => (
            <Chip key={f.value} icon={f.icon} selected={kind === f.value} count={counts[f.value]} onClick={() => setKind(f.value)}>
              {f.label}
            </Chip>
          ))}
        </div>
      ) : null}

      {error ? <AppAlert>{error}</AppAlert> : null}
      {note && !error && items.length > 0 ? <p className="text-xs text-ev-ink-2">{note}</p> : null}

      {!loading && hasSearched && !error && items.length === 0 ? (
        <AppEmptyState
          icon={<Search />}
          title="No matching context"
          description="Try a broader topic, a person's name, or a phrase that describes the decision you remember."
        />
      ) : null}

      <ul aria-live="polite" className="flex flex-col divide-y divide-ev-line">
        {shown.map((item, i) => (
          <li key={`${item.kind}-${item.kind === 'meeting' ? item.meeting.id : item.kind === 'capture' ? item.capture.id : item.dictation?.id ?? i}`}>
            {item.kind === 'meeting' ? (
              <Link
                href={`/app/meetings/${item.meeting.id}`}
                className="-mx-2 block rounded-[var(--ev-r-ctl)] px-2 py-3 transition hover:bg-[var(--ev-hover)]"
              >
                <div className="flex items-baseline justify-between gap-3">
                  <span className="truncate text-sm font-medium">{item.meeting.title}</span>
                  <span className="shrink-0 text-xs text-ev-ink-2">
                    {new Date(item.meeting.startedAt).toLocaleDateString()}
                  </span>
                </div>
                {item.summary ? <p className="mt-1 line-clamp-2 text-sm text-ev-ink">{item.summary}</p> : null}
                {item.excerpt ? (
                  <p className="mt-1 line-clamp-2 text-sm text-ev-ink-2">{item.excerpt}</p>
                ) : null}
              </Link>
            ) : item.kind === 'capture' ? (
              <Link
                href={`/app/captures/${item.capture.id}`}
                className="-mx-2 block rounded-[var(--ev-r-ctl)] px-2 py-3 transition hover:bg-[var(--ev-hover)]"
              >
                <div className="flex items-baseline justify-between gap-3">
                  <span className="truncate text-sm font-medium">{item.capture.title || CAPTURE_LABELS[item.capture.kind] || 'Capture'}</span>
                  <span className="shrink-0 text-xs text-ev-ink-2">
                    {CAPTURE_LABELS[item.capture.kind] ?? 'Capture'} · {new Date(item.capture.createdAt).toLocaleDateString()}
                  </span>
                </div>
                {item.excerpt ? (
                  <p className="mt-1 line-clamp-2 text-sm text-ev-ink-2">{item.excerpt}</p>
                ) : null}
              </Link>
            ) : (
              <DictationResult item={item} />
            )}
          </li>
        ))}
      </ul>
    </AppPage>
  );
}

const KIND_FILTERS: { value: KindFilter; label: string; icon: LucideIcon }[] = [
  { value: 'all', label: 'All', icon: Layers },
  { value: 'meeting', label: 'Meetings', icon: Users },
  { value: 'dictation', label: 'Voice notes', icon: AudioLines },
  { value: 'capture', label: 'Captures', icon: Image },
];

const CAPTURE_LABELS: Record<string, string> = { note: 'Note', image: 'Screenshot', video: 'Screen recording', audio: 'Audio clip' };

interface SearchMeeting {
  kind: 'meeting';
  excerpt?: string;
  summary?: string;
  meeting: { id: string; title: string; startedAt: number };
}

interface SearchDictation {
  kind: 'dictation';
  excerpt?: string;
  dictation?: { id: string; title: string; createdAt: number };
}

/** Dictations have no page of their own on the web; the result offers its text to copy. */
function DictationResult({ item }: { item: SearchDictation }) {
  const [copied, setCopied] = useState(false);
  const text = item.excerpt ?? '';
  const copy = () => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }, () => undefined);
  };
  return (
    <div className="py-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className="truncate text-sm font-medium">{item.dictation?.title || 'Dictation'}</span>
        <span className="flex shrink-0 items-center gap-2 text-xs text-ev-ink-2">
          {item.dictation ? new Date(item.dictation.createdAt).toLocaleDateString() : 'Dictation'}
          {text ? (
            <button type="button" onClick={copy} className={appButton('ghost', 'sm')} aria-label="Copy dictation text">
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          ) : null}
        </span>
      </div>
      {text ? <p className="mt-1 line-clamp-3 text-sm text-ev-ink-2">{text}</p> : null}
    </div>
  );
}

interface SearchCapture {
  kind: 'capture';
  excerpt?: string;
  capture: { id: string; kind: string; title: string; createdAt: number };
}

type SearchItem = SearchMeeting | SearchDictation | SearchCapture;

function parseSearchItems(value: unknown): SearchItem[] {
  if (!isRecord(value) || !Array.isArray(value.items)) return [];
  return value.items.flatMap((item): SearchItem[] => {
    if (!isRecord(item)) return [];
    const excerpt = typeof item.excerpt === 'string' ? item.excerpt : undefined;
    if (item.kind === 'dictation') {
      const d = isRecord(item.dictation) ? item.dictation : null;
      const dictation = d && typeof d.id === 'string' && typeof d.title === 'string' && typeof d.createdAt === 'number'
        ? { id: d.id, title: d.title, createdAt: d.createdAt }
        : undefined;
      return [{ kind: 'dictation', excerpt, dictation }];
    }
    if (item.kind === 'capture') {
      const c = isRecord(item.capture) ? item.capture : null;
      return c && typeof c.id === 'string' && typeof c.kind === 'string' && typeof c.title === 'string' && typeof c.createdAt === 'number'
        ? [{ kind: 'capture', excerpt, capture: { id: c.id, kind: c.kind, title: c.title, createdAt: c.createdAt } }]
        : [];
    }
    if (item.kind !== 'meeting' || !isRecord(item.meeting)) return [];
    const meeting = item.meeting;
    if (
      typeof meeting.id !== 'string' ||
      typeof meeting.title !== 'string' ||
      typeof meeting.startedAt !== 'number'
    ) {
      return [];
    }
    return [{
      kind: 'meeting',
      excerpt,
      summary: typeof item.summary === 'string' ? item.summary : undefined,
      meeting: { id: meeting.id, title: meeting.title, startedAt: meeting.startedAt },
    }];
  });
}
