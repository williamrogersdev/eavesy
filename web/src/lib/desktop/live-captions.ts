import { ECHO_WINDOW_MS, findEchoLines } from '@/lib/transcription/two-track';

/** A caption from the Mac's on-device recognizer (`recording:caption`). */
export interface LiveCaption {
  sessionId: string;
  track: string;
  text: string;
  isFinal: boolean;
  startMs: number;
  endMs: number;
  /**
   * Words only the fast preview recognizer has heard. Shown like any partial;
   * the accurate text replaces them under the same `startMs`.
   */
  preview?: boolean;
}

/** A line of a recording in progress (`live_transcript`): cloud, or provisional on-device text. */
export interface LiveLine {
  startMs: number;
  endMs: number;
  track: string | null;
  text: string;
  provisional: boolean;
}

/** Who a track is, for labelling captions: your mic, or the call's audio. */
export function trackLabel(track: string | null | undefined): string | null {
  if (track === 'mic') return 'You';
  if (track === 'system') return 'Others';
  return null;
}

/** The end of `text`, cut at a word, so a one-line caption shows the latest words. */
export function captionTail(text: string, max = 90): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const tail = clean.slice(clean.length - max);
  const space = tail.indexOf(' ');
  return `…${space > 0 && space < 20 ? tail.slice(space + 1) : tail}`;
}

/**
 * What to show under a live recording: the stored lines (cloud lines replace
 * provisional ones as they arrive), then whatever the recognizer is still
 * hearing that isn't stored yet.
 */
export interface LiveRow {
  text: string;
  provisional: boolean;
  /** "You" or "Others" when the line's track is known. */
  label: string | null;
  /** When it was said, in milliseconds from the start of the recording. */
  startMs: number;
}

export function liveView(lines: LiveLine[], partials: LiveCaption[], keep = 3): LiveRow[] {
  // Keep the last final on screen until its persisted row arrives. Tracks
  // advance independently: computer audio must not hide newer mic words.
  const lastEnd = new Map<string | null, number>();
  for (const line of lines) lastEnd.set(line.track, Math.max(lastEnd.get(line.track) ?? -1, line.endMs));
  const hearing = partials
    .filter((caption) => caption.text.trim() && caption.endMs > (lastEnd.get(caption.track) ?? -1))
    .sort((a, b) => a.startMs - b.startMs)
    .map(({ text, track, startMs, endMs }): LiveLine => ({ text, provisional: true, track, startMs, endMs }));
  return withoutEchoes([...lines, ...hearing])
    .slice(-keep)
    .map(({ text, provisional, track, startMs }) => ({ text, provisional, label: trackLabel(track), startMs }));
}

/**
 * Without headphones, the mic hears the call too, and the Mac writes the
 * other side's words down a second time as yours. The cloud takes those out
 * of the lines it stores; this does it for the words heard on this Mac that
 * are still provisional. It is stricter than the cloud's test: the mic hears
 * the speakers badly, so its copy seldom matches word for word, and a line
 * wrongly left out here comes back when the cloud's line replaces it.
 */
function withoutEchoes(heard: LiveLine[]): LiveLine[] {
  const mine = heard.filter((line) => line.provisional && line.track === 'mic');
  if (!mine.length) return heard;
  // Only what the call said around those words can be an echo of them. The
  // rest of a long meeting is settled, and this runs on every caption.
  const windows = windowsAround(mine);
  const near = (line: LiveLine) => line.track === 'system' && windows.some(({ from, to }) => line.startMs <= to && line.endMs >= from);
  const theirs = heard.filter(near);
  if (!theirs.length) return heard;
  const candidates = heard.flatMap((line, index) => (near(line) || (line.track === 'mic' && line.provisional)
    ? [{ id: String(index), speakerId: line.track === 'mic' ? 'you' : 'them', startMs: line.startMs, endMs: line.endMs, text: line.text }]
    : []));
  // `findEchoLines` only ever names lines of `you`: the call's own words always stay.
  const echoes = new Set(findEchoLines(candidates));
  // Split into words once, not once for every line of yours.
  const said = theirs.map((other) => ({ startMs: other.startMs, endMs: other.endMs, words: wordsOf(other.text) }));
  return heard.filter((line, index) => !(line.provisional && line.track === 'mic' && (echoes.has(String(index)) || mostlyTheirWords(line, said))));
}

/** The stretches an echo of `lines` could be in, joined where they meet: one line left over from long ago is its own. */
function windowsAround(lines: LiveLine[]): { from: number; to: number }[] {
  const windows: { from: number; to: number }[] = [];
  for (const line of [...lines].sort((a, b) => a.startMs - b.startMs)) {
    const from = line.startMs - ECHO_WINDOW_MS;
    const to = line.endMs + ECHO_WINDOW_MS;
    const last = windows[windows.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to); else windows.push({ from, to });
  }
  return windows;
}

const wordsOf = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);

/** Most of what the mic heard here is what the call was saying at that moment. */
function mostlyTheirWords(mine: LiveLine, theirs: { startMs: number; endMs: number; words: string[] }[]): boolean {
  const said = wordsOf(mine.text);
  if (!said.length) return false;
  const around = new Set(theirs
    .filter((other) => other.startMs <= mine.endMs + ECHO_WINDOW_MS && other.endMs >= mine.startMs - ECHO_WINDOW_MS)
    .flatMap((other) => other.words));
  if (!around.size) return false;
  const shared = said.filter((word) => around.has(word)).length;
  // A word or two must all be theirs ("yeah" is too easily your own); longer lines, most of them.
  return said.length < 4 ? shared === said.length && said.length > 1 : shared * 10 >= said.length * 6;
}

/** Everything heard so far in one recording: the settled lines and, per track, what is still being heard. */
export interface RunningTranscript {
  sessionId: string | null;
  finals: LiveCaption[];
  partials: Record<string, LiveCaption>;
}

export const EMPTY_RUNNING: RunningTranscript = { sessionId: null, finals: [], partials: {} };

/** Adds a caption; one from another recording starts over. */
export function addCaption(state: RunningTranscript, caption: LiveCaption): RunningTranscript {
  const base = state.sessionId === caption.sessionId ? state : { ...EMPTY_RUNNING, sessionId: caption.sessionId };
  if (!caption.text.trim()) return base;
  const samePhrase = (previous: LiveCaption) => {
    const overlap = Math.min(previous.endMs, caption.endMs) - Math.max(previous.startMs, caption.startMs);
    const longest = Math.max(previous.endMs - previous.startMs, caption.endMs - caption.startMs);
    if (previous.track !== caption.track) return false;
    if (previous.startMs === caption.startMs) return true;
    const shortest = Math.min(previous.endMs - previous.startMs, caption.endMs - caption.startMs);
    const coverage = previous.isFinal && caption.isFinal ? longest : shortest;
    if (overlap <= 0 || overlap <= coverage / 2) return false;
    const normalize = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
    const left = normalize(previous.text);
    const right = normalize(caption.text);
    if (!left.trim() || !right.trim()) return false;
    if (previous.isFinal && caption.isFinal) return left === right;
    return left.includes(right) || right.includes(left);
  };
  const partials = Object.fromEntries(Object.entries(base.partials).filter(([, previous]) => !samePhrase(previous)));
  if (!caption.isFinal) {
    if (!base.finals.some(samePhrase)) partials[`${caption.track}:${caption.startMs}`] = caption;
    return { ...base, partials };
  }
  return { ...base, finals: [...base.finals.filter((previous) => !samePhrase(previous)), caption], partials };
}

/**
 * Lets go of the settled captions the stored lines already cover: `liveView`
 * would never show them again, and a long meeting has thousands.
 */
export function dropStored(state: RunningTranscript, lines: LiveLine[]): RunningTranscript {
  const lastEnd = new Map<string | null, number>();
  for (const line of lines) lastEnd.set(line.track, Math.max(lastEnd.get(line.track) ?? -1, line.endMs));
  const finals = state.finals.filter((caption) => caption.endMs > (lastEnd.get(caption.track) ?? -1));
  return finals.length === state.finals.length ? state : { ...state, finals };
}

/** The running transcript as plain text: settled words, then the words still being heard. */
export function runningText(state: RunningTranscript): string {
  const byTime = (a: LiveCaption, b: LiveCaption) => a.startMs - b.startMs || a.endMs - b.endMs;
  return [...state.finals, ...Object.values(state.partials)].sort(byTime)
    .map((caption) => caption.text.trim())
    .filter(Boolean)
    .join(' ');
}
