import { score } from '@/lib/launcher/filter';
import type { Recording } from '@/lib/launcher/types';

/** Turns a stored transcript (markdown with timestamps) into plain text. */
export function plainTranscript(text: string): string {
  return text.replace(/^# [^\n]*\n+(?:## Transcript\n+)?/, '')
    .replace(/^\*\*\[\d{2}:\d{2}:\d{2}\] ([^\n]*?):\*\* /gm, '$1: ')
    .replace(/^\[\d{2}:\d{2}:\d{2}\] /gm, '').trim();
}

export type HistoryFilter = 'all' | 'voice' | 'meetings' | 'screens' | 'notes';

/** The line above a search's results: that it is still looking, or how many it found and how to open one. */
export function searchStatus({ query, searching, count, more = false }: { query: string; searching: boolean; count: number; more?: boolean }): string {
  const words = `“${query.trim()}”`;
  if (searching) return `Searching for ${words}…`;
  if (count === 0) return `No results for ${words}`;
  // Further pages are not counted, only known to exist.
  return `${count}${more ? '+' : ''} ${count === 1 && !more ? 'result' : 'results'} for ${words}`;
}

/** When a note was last added to, for one changed well after it was made; null otherwise. */
export function updatedLabel(rec: Pick<Recording, 'startedAt' | 'updatedAt'>, now: number): string | null {
  if (!rec.updatedAt || rec.updatedAt - rec.startedAt < 60_000) return null;
  const day = dayLabel(rec.updatedAt, now);
  return `Updated ${day === 'Today' ? timeOfDay(rec.updatedAt) : day.toLowerCase() === 'yesterday' ? 'yesterday' : day}`;
}

export const FILTERS: { value: HistoryFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'voice', label: 'Voice' },
  { value: 'meetings', label: 'Meetings' },
  { value: 'screens', label: 'Screens' },
  { value: 'notes', label: 'Notes' },
];

/** What the search field looks through, said in the field: the filter in use, or everything. */
export const SEARCH_SCOPE: Record<HistoryFilter | 'favorites', string> = {
  all: 'Search all captures',
  voice: 'Search voice notes',
  meetings: 'Search meetings',
  screens: 'Search screens',
  notes: 'Search notes',
  favorites: 'Search favorites',
};

/**
 * The filter that shows a capture just made: the one in use when it already
 * shows that kind, else everything.
 */
export function filterShowing(current: HistoryFilter | 'favorites', made: Exclude<HistoryFilter, 'all'> | null): HistoryFilter {
  return made !== null && current === made ? made : 'all';
}

/** How each source reads in the panel, and which filter shows it. The one table for both. */
const SOURCE_KIND: Record<Recording['source'], { label: string; filter: Exclude<HistoryFilter, 'all'> }> = {
  mic: { label: 'Voice note', filter: 'voice' },
  dictation: { label: 'Voice note', filter: 'voice' },
  both: { label: 'Meeting', filter: 'meetings' },
  system: { label: 'Meeting', filter: 'meetings' },
  screen: { label: 'Video', filter: 'screens' },
  screenshot: { label: 'Screenshot', filter: 'screens' },
  context_snapshot: { label: 'Screen context', filter: 'screens' },
  image: { label: 'Image', filter: 'screens' },
  note: { label: 'Note', filter: 'notes' },
  upload: { label: 'Upload', filter: 'voice' },
};

export function filterOf(rec: Recording): Exclude<HistoryFilter, 'all'> {
  if (rec.source === 'upload') return rec.hasVideo ? 'screens' : 'voice';
  return (SOURCE_KIND[rec.source] ?? SOURCE_KIND.mic).filter;
}

/** The kind label on a row's meta line ("Voice note", "Meeting"); an upload shows its title. */
export function kindLabel(rec: Recording): string {
  if (rec.source === 'upload') return rec.title || 'Upload';
  return (SOURCE_KIND[rec.source] ?? SOURCE_KIND.mic).label;
}

/** Newest first, narrowed by chip and search (title + transcript). */
export function visibleRecordings(recordings: Recording[], filter: HistoryFilter, query: string): Recording[] {
  const q = query.trim();
  return recordings
    .filter((rec) => filter === 'all' || filterOf(rec) === filter)
    .filter((rec) => !q || score(q, rec.title, `${plainTranscript(rec.transcript ?? '')} ${rec.summary ?? ''}`) >= 0)
    .sort((a, b) => b.startedAt - a.startedAt);
}

export function countByFilter(recordings: Recording[]): Record<HistoryFilter, number> {
  const counts: Record<HistoryFilter, number> = { all: recordings.length, voice: 0, meetings: 0, screens: 0, notes: 0 };
  for (const rec of recordings) counts[filterOf(rec)] += 1;
  return counts;
}

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "Today", "Yesterday", a weekday within the last week, then "Mar 4" (with the year when it isn't this one). */
export function dayLabel(ms: number, now: number): string {
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const date = new Date(ms);
  if (days < 7) return date.toLocaleDateString(undefined, { weekday: 'long' });
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

export interface DayGroup { label: string; items: Recording[] }

/** Consecutive recordings of the same day, keeping their order. */
export function groupByDay(recordings: Recording[], now: number): DayGroup[] {
  const groups: DayGroup[] = [];
  for (const rec of recordings) {
    const label = dayLabel(rec.startedAt, now);
    const last = groups.at(-1);
    if (last?.label === label) last.items.push(rec);
    else groups.push({ label, items: [rec] });
  }
  return groups;
}

/** Splits text around case-insensitive matches of the query, for highlighting. */
export function highlightParts(text: string, query: string): { text: string; hit: boolean }[] {
  const q = query.trim();
  if (!q) return [{ text, hit: false }];
  // The words as typed, or each of them where they don't stand together: search finds those too.
  const words = text.toLowerCase().includes(q.toLowerCase()) ? [q] : q.split(/\s+/);
  const wanted = new Set(words.map((word) => word.toLowerCase()));
  // Longest first, so "note" never cuts "notes" short.
  const escaped = [...wanted].sort((a, b) => b.length - a.length).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return text
    .split(new RegExp(`(${escaped.join('|')})`, 'gi'))
    .filter((part) => part !== '')
    .map((part) => ({ text: part, hit: wanted.has(part.toLowerCase()) }));
}

export function clock(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function timeOfDay(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** A capture attached to a question, as its chip and Eavesy name it: "Voice note · 9:41 AM", or "Meeting · Yesterday 3:10 PM". */
export function askLabel(rec: Recording, now: number): string {
  const day = dayLabel(rec.startedAt, now);
  return `${kindLabel(rec)} · ${day === 'Today' ? '' : `${day} `}${timeOfDay(rec.startedAt)}`;
}

/**
 * What the history area shows. Until the first page arrives it is loading (search
 * and an empty list, never the empty mascot), and a failed load is never "empty".
 */
export type HistoryView = 'loading' | 'empty' | 'list';
export function historyView(page: { counts: { all: number } } | null, error: string | null, live: boolean): HistoryView {
  if (live) return 'list';
  if (page === null) return error ? 'list' : 'loading';
  return page.counts.all === 0 && !error ? 'empty' : 'list';
}

/** Whether two rows carry the same data, field by field (every Recording field is flat). */
export function sameRecording(a: Recording, b: Recording): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof Recording>;
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

/**
 * Keeps the previous object for every row whose data didn't change, so memoized
 * rows skip re-rendering after a refresh. Returns `previous` itself when nothing changed.
 */
export function reuseRows(previous: readonly Recording[], next: Recording[]): Recording[] {
  if (previous.length === 0) return next;
  const old = new Map(previous.map((row) => [row.id, row]));
  let changed = previous.length !== next.length;
  const rows = next.map((row, index) => {
    const kept = old.get(row.id);
    const out = kept && sameRecording(kept, row) ? kept : row;
    if (out !== previous[index]) changed = true;
    return out;
  });
  return changed ? rows : (previous as Recording[]);
}

/** The titles a capture gets before anything names it. */
const PLACEHOLDER_TITLES = new Set(['meeting recording', 'untitled recording', 'meeting', 'voice memo', 'screen recording']);

/** A meeting's own name, or null while it still has the one every recording starts with. */
export function meetingTitle(rec: Pick<Recording, 'title'>): string | null {
  const title = rec.title.trim();
  return title && !PLACEHOLDER_TITLES.has(title.toLowerCase()) ? title : null;
}

/** Skip generic labels and titles made by clipping the start of the transcript. */
export function noteTitle(rec: Pick<Recording, 'title'>, text: string): string | null {
  const title = meetingTitle(rec);
  if (!title || /^(voice note|note|talk|dictation|untitled)$/i.test(title)) return null;
  const start = title.toLowerCase().replace(/[.…]+$/, '').trim();
  return text.trimStart().toLowerCase().startsWith(start) ? null : title;
}

export interface BriefSection { heading: string; items: string[] }
/** What a meeting was about: a few sentences, then its decisions, action items and so on. */
export interface MeetingBrief { overview: string; sections: BriefSection[] }

const inline = (text: string) => text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim();

/** Reads a stored summary (markdown: a paragraph, then "## Decisions" style lists). Null when it says nothing. */
export function meetingBrief(summary: string | undefined): MeetingBrief | null {
  if (!summary?.trim()) return null;
  const overview: string[] = [];
  const sections: BriefSection[] = [];
  let section: BriefSection | null = null;
  for (const raw of summary.split('\n')) {
    const line = raw.trim();
    if (!line || /^# /.test(line)) continue;
    const heading = /^#{2,6} +(.*)$/.exec(line);
    if (heading) {
      section = { heading: inline(heading[1]), items: [] };
      sections.push(section);
      continue;
    }
    const text = inline(section ? line.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '') : line.replace(/^[-*+]\s+/, ''));
    if (!text) continue;
    if (section) section.items.push(text);
    else overview.push(text);
  }
  const filled = sections.filter((entry) => entry.items.length > 0);
  if (overview.length === 0 && filled.length === 0) return null;
  return { overview: overview.join(' '), sections: filled };
}

/** How a section's heading reads for one item. */
const ONE: Record<string, string> = { decisions: 'decision', 'action items': 'action item', 'follow-ups': 'follow-up', 'open questions': 'open question' };

/** "3 decisions · 2 action items": what a brief holds beyond its overview. */
export function briefCounts(brief: MeetingBrief): string {
  return brief.sections
    .map(({ heading, items }) => {
      const name = heading.toLowerCase();
      return `${items.length} ${items.length === 1 ? ONE[name] ?? name : name}`;
    })
    .join(' · ');
}

/** Whether the text holds every word of the search, as the history search matches them. */
export function matchesEveryWord(query: string, text: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = text.toLowerCase();
  return words.length > 0 && words.every((word) => hay.includes(word));
}

/** Whether a search matched only in the transcript, so the row must show it for the hit to be seen. */
export function hitOnlyInTranscript(query: string, shown: string, transcript: string): boolean {
  return !matchesEveryWord(query, shown) && matchesEveryWord(query, `${shown} ${transcript}`);
}
