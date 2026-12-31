import { memo, StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { AudioLines, ArrowDown, ArrowUp, Camera, Check, ChevronDown, Clapperboard, ClipboardList, Copy, EyeOff, FolderDown, History, House, ImagePlus, Images, Languages, Maximize2, Mic, MicOff, Highlighter, Minus, Pause, PencilLine, Play, Plus, Search, ShieldCheck, Sparkles, Square, Users, Volume2, X } from 'lucide-react';
import { useLiveLines } from '@/components/launcher/use-live-lines';
import type { AssistantThread } from '@/lib/desktop/bridge';
import { workingLine } from '@/components/launcher/eavesy-model';
import type { LiveRow } from '@/lib/desktop/live-captions';
import { clock } from '@/components/launcher/history-model';
import { DISCARD_ASKS_AFTER_SEC, DISCARD_CONFIRM_MS } from '@/components/launcher/discard';
import { errMsg } from '@/lib/desktop/errors';
import { addCaption, EMPTY_RUNNING, runningText, type LiveCaption } from '@/lib/desktop/live-captions';
import { mergeTranscript } from '@/lib/desktop/live-edit';
import { learnedLabel, learnedPending, type LearningEvent } from '@/lib/desktop/learning';
import { hasAttachedTranscript, splitAttached } from '@/lib/transcription/attached-transcript';
import { ATTACH_TRANSCRIPT_HINT, isWritingChoice, sameWriting, WRITING_CHOICES, writingChoice, writingFor, writingFrom, type DictationStyle, type Writing } from '@/lib/transcription/dictation-style';
import { prettyAccel } from '@/lib/launcher/accel';
import { ON_LINUX } from '@/lib/launcher/platform';
import { requestTranslation } from '@/lib/translation/client';
import { languageName, type Language } from '@/lib/translation/languages';
import { joinTranslatedChunks, translationChunks } from '@/lib/translation/use-inline-translation';
import { clicksLabel, invoke, NO_MARKING, tauri, useEvent, useMarking, type MarkingState } from './marking';
import { HELD_PHASES, holdMs, type Receipt } from './hud-hold';
import { changeOutcome, needsRewrite, PLAIN, toneRow, type TonePick, type WrittenAs } from './hud-writing';
import { findLanguages, loadRecentLanguages, rememberLanguage, saveRecentLanguages } from './hud-language';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { AS_TYPED } from '@/lib/as-typed';

type Phase = 'idle' | 'saved' | 'recording' | 'transcribing' | 'done' | 'failed' | 'prompt';

interface HudState {
  phase: Phase;
  sessionId: string | null;
  mode: string | null;
  startedAtMs: number | null;
  /** Since when a screen recording has been paused (`hud::set_paused`). On
   * resume Rust moves `startedAtMs` on by the pause, so the timer carries on. */
  pausedAtMs?: number | null;
  message: string | null;
  /** Where the words went when they were not pasted ("Copied — …"). */
  notice?: string | null;
  /** What happened to a finished dictation's words, and whether it opens
   * straight into its drawer. Rust decides both, as it sizes the window. */
  receipt?: Receipt | null;
  destination?: string | null;
  opensItself?: boolean;
  /** The tone in force for a finished dictation's words, when the server said. */
  written?: WrittenAs | null;
  /** Whether the bar sits in the lower half of the screen (drawers open upward). */
  low?: boolean;
  /** The resting bar is open (hud.rs `EXPANDED`); otherwise idle is the tiny pill. */
  expanded?: boolean;
}

/**
 * Raw errors from Rust that are written for logs, not people, and what the
 * control says instead. Anything else lower-case (Rust's own convention for
 * internal errors) or naming a missing command falls back to the action's copy.
 */
const ERROR_COPY: [RegExp, string][] = [
  [/no active capture with that id/i, 'That recording has already stopped'],
  [/could not create the paste key press/i, 'Couldn’t paste automatically'],
  [/pasting is only supported on macOS/i, 'Couldn’t paste here'],
  [/^Could not change the tone:/, 'Couldn’t change the tone. Try again?'],
  [/^Could not put the rewrite in place:/, 'Couldn’t put the rewrite in place'],
  [/^Choose a language and enter up to/, 'Couldn’t translate that. Try again?'],
];

/** What the control says when an action fails: `errMsg`'s text, mapped to user copy. */
function hudError(error: unknown, fallback: string): string {
  const raw = errMsg(error, fallback).trim();
  for (const [pattern, copy] of ERROR_COPY) if (pattern.test(raw)) return copy;
  if (/^[a-z]/.test(raw) || /\bcommand\b.*\bnot found\b|::|os error|panicked/i.test(raw)) return fallback;
  return raw;
}

document.documentElement.style.background = 'transparent';
document.body.style.background = 'transparent';

/**
 * The control's shape in each phase, the same as `size_for` in hud.rs: the
 * window takes that size when the phase changes, and this lays it out.
 */
type Size = 'pill' | 'receipt' | 'bar' | 'wide' | 'result' | 'shot' | 'video' | 'clip' | 'meeting';

/** How the control looks, from Settings → Pill: lines of live words, its colour, how solid it is (percent), and compact vs command bar. */
type Look = { lines: 0 | 1 | 2 | 4 | 8; tint: string; opacity: number; compact: boolean; low: boolean };

const DEFAULT_LOOK: Look = { lines: 0, tint: 'auto', opacity: 64, compact: false, low: true };
/** The window's height with the dictation options open (`OPTIONS_HEIGHT` in hud.rs). */
const OPTIONS_HEIGHT = 292;
/** How much taller the command bar's row is than the compact pill's controls (`CONTROLS_ROW` in hud.rs). */
const TALLER_ROW = 8;
/** The control at rest: the note pill (`MINI_SIZE` in hud.rs). */
const MINI_SIZE: [number, number] = [360, 36];
/** The window's height with the idle capture menu open (`CAPTURE_MENU_HEIGHT` in hud.rs). */
const CAPTURE_MENU_HEIGHT = 246;
/** How long Stop waits for a live correction to reach the app before stopping anyway. */
const LIVE_EDIT_WAIT_MS = 1500;
/** How long the pill confirms a word added to the dictionary. */
const LEARNED_MS = 4000;
/** A finished dictation's tone change: what it's rewritten from, what's picked, and where the rewrite went. */
interface ToneChange extends TonePick {
  sessionId: string;
  /** The words as pasted, which every rewrite starts from; null once typed over (the words as they are now). */
  base: string | null;
  busy: boolean;
  landed: 'replaced' | 'copied' | null;
}

/** A finished dictation's translation: what it's translated from, into which language, and where it went. */
interface TranslationChange {
  sessionId: string;
  /** The words before any translation, which "Original" goes back to; null once typed over or rewritten. */
  base: string | null;
  /** The language the words are in now, or null for the original. */
  language: Language | null;
  busy: boolean;
  landed: 'replaced' | 'copied' | null;
}

/** Past this many characters (MAX_POLISH_CHARS on the server) words are too long to rewrite here. */
const MAX_REWRITE_CHARS = 20_000;

/** In the browser preview, rewrites of the sample words instead of a server round trip. */
const PREVIEW_REWRITES: Record<Exclude<DictationStyle, 'natural' | 'verbatim'>, string> = {
  professional: 'For the onboarding email, I suggest leading with the mascot, using one screenshot rather than three, and closing with the shortcut so that people try it immediately.',
  friendly: 'Ideas for the onboarding email: let’s lead with the mascot, keep it to one screenshot instead of three, and finish on the shortcut so people can try it right away!',
  concise: 'Onboarding email: lead with the mascot, one screenshot not three, end on the shortcut.',
};
const PREVIEW_FOR_AGENTS = 'Draft the onboarding email.\n\nLead with the mascot, use one screenshot rather than three, and end on the shortcut so people try it straight away.';

/** How long the pointer rests on a finished dictation before its drawer opens. */
const PEEK_DWELL_MS = 250;

/** Settles when `task` does (true), or after `ms` (false), whichever comes first. */
function within(task: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(false), ms);
    void task.catch(() => {}).finally(() => { window.clearTimeout(timer); resolve(true); });
  });
}

function lookFrom(value: unknown): Look {
  const raw = value as { hud_preview_lines?: unknown; hud_translucent?: unknown; hud_tint?: unknown; hud_opacity?: unknown; hud_compact?: unknown; launcher_position?: unknown; lines?: unknown; translucent?: unknown; tint?: unknown; opacity?: unknown; compact?: unknown; low?: unknown } | null;
  const lines = raw?.hud_preview_lines ?? raw?.lines;
  const translucent = raw?.hud_translucent ?? raw?.translucent;
  const tint = raw?.hud_tint ?? raw?.tint;
  const opacity = raw?.hud_opacity ?? raw?.opacity;
  const compact = raw?.hud_compact ?? raw?.compact;
  const pos = typeof raw?.launcher_position === 'string' ? raw.launcher_position : '';
  const low = typeof raw?.low === 'boolean' ? raw.low : pos ? pos.startsWith('bottom_') : DEFAULT_LOOK.low;
  return {
    lines: lines === 0 || lines === 1 || lines === 2 || lines === 4 || lines === 8 ? lines : DEFAULT_LOOK.lines,
    tint: typeof tint === 'string' && tint ? tint : DEFAULT_LOOK.tint,
    // Before there was a level there was a switch: see-through or solid.
    opacity: typeof opacity === 'number' ? Math.min(100, Math.max(30, opacity)) : translucent === false ? 100 : DEFAULT_LOOK.opacity,
    compact: compact === true,
    low,
  };
}

/** What the pill says happened to a finished dictation's words, or null when it isn't one. */
function receiptFor(state: HudState): Receipt | null {
  return state.phase === 'done' && state.message?.trim() ? state.receipt ?? null : null;
}

/** "16 words", for the Pasted stamp. */
function wordCount(text: string): string {
  const count = text.trim() ? text.trim().split(/\s+/).length : 0;
  return `${count.toLocaleString()} ${count === 1 ? 'word' : 'words'}`;
}

/** The HUD mode for talking to Eavesy (`voice::MODE` in Rust). */
const EAVESY_MODE = 'assistant';

/** A failure this short is read on the pill (`FAILED_LINE` in hud.rs). */
const FAILED_LINE = 44;
function sizeFor(state: HudState, lines: Look['lines'], peek: boolean, meetingOpen: boolean): Size {
  const video = state.mode === 'video';
  switch (state.phase) {
    case 'idle':
      return 'pill';
    case 'saved':
      // A save that says why the words weren't typed has a line to read, as a failure does.
      return state.notice ? 'wide' : 'pill';
    case 'recording':
      if (video) return 'video';
      // Same as `size_for` in hud.rs: a meeting records in the pill until its transcript is opened.
      if (state.mode === 'meeting') return meetingOpen ? 'meeting' : 'bar';
      return lines === 0 ? 'bar' : 'wide';
    case 'transcribing':
      return video ? 'pill' : lines === 0 ? 'bar' : 'wide';
    case 'failed':
      return (state.message?.trim().length ?? 0) <= FAILED_LINE ? 'pill' : 'wide';
    case 'prompt':
      return 'wide';
    case 'done':
      if (state.mode === 'image') return 'shot';
      if (state.mode === EAVESY_MODE) return 'result';
      if (video) return 'clip';
      if (state.message?.trim()) return peek ? 'result' : 'receipt';
      return state.notice ? 'wide' : 'pill';
  }
}

const PREVIEW_SIZES: Record<Size, [number, number]> = { pill: [300, 36], receipt: [360, 36], bar: [360, 36], wide: [400, 142], result: [400, 176], shot: [360, 172], video: [400, 36], clip: [380, 36], meeting: [400, 380] };

function browserPreviewState(): HudState | null {
  if (tauri()) return null;
  const params = new URLSearchParams(window.location.search);
  const phase = (params.get('hud') ?? 'idle') as Phase;
  const mode = params.has('image') ? 'image' : params.has('video') ? 'video' : params.has('eavesy') ? EAVESY_MODE : params.has('meeting') ? 'meeting' : 'audio';
  return {
    phase,
    sessionId: params.has('opening') ? null : 'preview',
    mode,
    notice: params.get('notice'),
    // Rust's reading of a finished dictation (`hud::shown`), stood in for here.
    receipt: phase !== 'done' || mode !== 'audio' ? null : params.get('notice')?.includes('Accessibility') ? 'blocked' : params.get('notice')?.startsWith('Left as typed') ? 'kept' : params.has('notice') ? 'copied' : 'pasted',
    // The server's word on the tone (`?style=concise&forai`; `?plain` when the model didn't apply it, `?untold` when it didn't say).
    written: phase === 'done' && mode === 'audio' && !params.has('untold') ? { ...browserPreviewWriting() ?? PLAIN, projectId: params.get('project'), applied: !params.has('plain') } : null,
    opensItself: phase === 'done' && mode === 'audio' && !params.has('opening') && !params.has('receipt') && !params.get('notice')?.includes('Accessibility'),
    // `?hud=recording&video&paused`: a screen recording paused 12s ago.
    pausedAtMs: phase === 'recording' && mode === 'video' && params.has('paused') ? Date.now() - 12_000 : null,
    // A meeting prompt counts down to its deadline (`?ask` only asks).
    // `?video&opening&countdown` is the count before a screen recording; without `countdown` it is "Starting…".
    startedAtMs: phase === 'prompt' ? (params.has('ask') ? null : Date.now() + 9_000) : params.has('opening') ? (params.has('countdown') ? Date.now() + 3_000 : null) : Date.now() - 78_000,
    message: phase === 'done' && mode === 'audio'
      ? params.has('long')
        ? Array.from({ length: Number(params.get('long')) || 12 }, (_, i) => `Point ${i + 1}: lead with the mascot, keep one screenshot instead of three, and end on the shortcut so people try it straight away.`).join(' ')
        : 'Ideas for the onboarding email: lead with the mascot, keep one screenshot instead of three, and end on the shortcut so people try it straight away.'
      : phase === 'done' && mode === EAVESY_MODE ? 'Six dev servers are running. Two are from sessions that ended: vite on 5173 (eavesy, archived at 2:40) and bun test (repackify, ended at 3:05). Want me to stop those two?'
      : phase === 'failed' ? 'No speech was heard'
      : phase === 'prompt' ? 'Design review' : null,
  };
}

/** In the browser preview, the account's dictation tone (`?style=concise&forai`). */
function browserPreviewWriting(): Writing | null {
  if (tauri()) return null;
  const params = new URLSearchParams(window.location.search);
  const writing = writingFrom({ style: params.get('style') ?? 'natural', forAgents: params.has('forai') }) ?? PLAIN;
  return { style: writing.style, forAgents: writing.forAgents };
}

function browserPreviewPeek(): string | null {
  return !tauri() && new URLSearchParams(window.location.search).has('peek') ? 'preview' : null;
}

function browserPreviewLearned(): { text: string; tone: 'leaf' } | null {
  if (tauri()) return null;
  const word = new URLSearchParams(window.location.search).get('learned');
  return word ? { text: learnedLabel({ status: 'saved', learned: 1, words: [{ from: word, to: word }] }) ?? word, tone: 'leaf' } : null;
}

function browserPreviewMarking(): MarkingState {
  if (tauri()) return NO_MARKING;
  const params = new URLSearchParams(window.location.search);
  const marks = Number(params.get('marks') ?? 0);
  return {
    sessionId: 'preview',
    clicks: Number(params.get('clicks') ?? 4),
    marks: Array.from({ length: marks }, (_, i) => ({ number: i + 1, rect: null })),
    tool: params.get('marking') === 'area' ? 'area' : params.has('marking') ? 'element' : null,
    shortcut: '⌥H',
  };
}

/** In the browser preview (`?words`), words heard so far; the app hears them through `useLiveLines`. */
function browserPreviewWords(): string {
  if (tauri() || !new URLSearchParams(window.location.search).has('words')) return '';
  return runningText(addCaption(EMPTY_RUNNING, {
    sessionId: 'preview',
    track: 'mic',
    text: 'so the plan is we ship on Thursday and ask Sam for the deck before the call',
    isFinal: false,
    startMs: 0,
    endMs: 4_000,
  }));
}
const PREVIEW_WORDS = browserPreviewWords();

/** In the browser preview (`?meeting`; `&quiet` before anyone has spoken), a call a few minutes in. */
function browserPreviewMeeting(): LiveRow[] {
  const params = new URLSearchParams(window.location.search);
  if (tauri() || !params.has('meeting') || params.has('quiet')) return [];
  const said: [LiveRow['label'], string][] = [
    ['Others', 'Thanks for making time. I wanted to walk through where the pilot stands before we talk about pricing.'],
    ['You', 'Sure. We have had it with the support team for three weeks now.'],
    ['Others', 'And how has that gone? Last time you mentioned the hand-off notes were the sticking point.'],
    ['You', 'Better. The notes land in the ticket now, so nobody retypes them. The one gap is search across older calls.'],
    ['Others', 'That is on the list for this quarter. I can send you the date once engineering confirms it.'],
    ['You', 'That would help. If search is there by January we would move the whole team over.'],
    ['Others', 'Understood. On pricing, the annual plan comes to eighteen a seat, and we would hold that for two years.'],
    ['You', 'Let me take that to finance. Can you put it in writing along with the search date?'],
    ['Others', 'I will send both by Friday.'],
    ['You', 'Great. Then let us meet again the week after and'],
  ];
  return said.map(([label, text], i) => ({ label, text, startMs: i * 21_000, provisional: i === said.length - 1 }));
}
const PREVIEW_MEETING = browserPreviewMeeting();
const PREVIEW_OVERVIEW: MeetingOverview = {
  tldr: 'The pilot with the support team is going well. Moving the whole team over depends on search across older calls, and pricing is on the table at eighteen a seat.',
  decisions: [{ text: 'Meet again the week after next to decide.' }],
  actionItems: [{ text: 'Send the annual price and the search date in writing by Friday', owner: 'Others' }, { text: 'Take the price to finance', owner: 'You' }],
  openQuestions: [{ text: 'Will search across older calls ship by January?' }],
};

/**
 * The window's own size. Rust sizes it for each phase before the renderer
 * hears of the phase, but the drawer can be asked for here first (editing,
 * saving, a rewrite) and a resize can lag: drawing for a size the window
 * doesn't have yet cuts off its controls. Null in the browser preview.
 */
function useViewportHeight(): number | null {
  const read = () => (tauri() ? window.innerHeight : null);
  const [height, setHeight] = useState(read);
  useEffect(() => {
    if (!tauri()) return;
    const update = () => setHeight(read());
    window.addEventListener('resize', update);
    // A resize between the first render and the listener isn't missed.
    update();
    return () => window.removeEventListener('resize', update);
  }, []);
  return height;
}

/** Below this height the window is a one-row pill: no words fit under the controls. */
const ROOM_FOR_WORDS = 60;
/** The recording bar's row (`.ctl-top` at data-size="bar"); a shorter window gets the pill's 36px row. */
const BAR_ROW = 40;

const PASTE_KEYS = ON_LINUX ? 'Ctrl+V' : '⌘V';

/** How long an error on the idle pill stays before Talk comes back. */
const IDLE_ERROR_MS = 6000;

/**
 * Whether the mic is being heard during a screen recording, from
 * `recording:level` (every 100ms). The level lives in a ref and the flags are
 * read on the recording's 1s tick, so the level never re-renders the HUD.
 */
function useMicSignal(sessionId: string | null, active: boolean, now: number): { heard: boolean; silent: boolean } {
  const signal = useRef({ sessionId: null as string | null, rms: 0, at: 0 });
  useEvent('recording:level', (payload) => {
    if (!active) return;
    const value = payload as { sessionId: string; rms: number };
    if (value.sessionId === sessionId) signal.current = { sessionId, rms: value.rms, at: Date.now() };
  });
  // Nothing arrives while it is off (a pause): forget the last level then, so
  // the quiet since is not read as a dead microphone when it comes back.
  useEffect(() => {
    if (!active) signal.current = { sessionId: null, rms: 0, at: 0 };
  }, [active]);
  const own = active && signal.current.sessionId === sessionId ? signal.current : { rms: 0, at: 0 };
  return { heard: now - own.at < 2000 && own.rms >= 0.002, silent: own.at > 0 && now - own.at > 5000 };
}

/**
 * The dictation shortcut and how the control looks. Both come from one
 * `get_settings` at start (retried while the app is still starting); after
 * that only `hud:look` changes the look, so a slow first read can't undo a
 * change made in Settings meanwhile. The shortcut is read again when the look
 * or the hotkeys change, never on hover.
 */
function useHudSettings(recording: boolean): {
  shortcut: string;
  talkShortcut: string;
  hideShortcut: string;
  clipShortcut: string;
  shotsShortcut: string;
  downloadsShortcut: string;
  noteShortcut: string;
  screenShortcut: string;
  toggleShortcut: string;
  look: Look;
  typeLive: boolean;
  setTypeLive: (on: boolean) => void;
} {
  const [shortcut, setShortcut] = useState(() => tauri() ? '' : 'fn');
  const [talkShortcut, setTalkShortcut] = useState(() => tauri() ? '' : '⌥⇧Space');
  const [hideShortcut, setHideShortcut] = useState(() => tauri() ? '' : '⌥⇧H');
  const [clipShortcut, setClipShortcut] = useState(() => tauri() ? '' : '⌥⇧V');
  const [shotsShortcut, setShotsShortcut] = useState(() => tauri() ? '' : '⌥⇧S');
  const [downloadsShortcut, setDownloadsShortcut] = useState(() => tauri() ? '' : '⌥⇧D');
  const [noteShortcut, setNoteShortcut] = useState(() => tauri() ? '' : '⌥⇧N');
  const [screenShortcut, setScreenShortcut] = useState(() => tauri() ? '' : '⌥⇧R');
  const [toggleShortcut, setToggleShortcut] = useState(() => tauri() ? '' : '⌘⇧Space');
  const [look, setLook] = useState<Look>(() => {
    const params = new URLSearchParams(window.location.search);
    return tauri() ? DEFAULT_LOOK : lookFrom({
      lines: params.has('lines') ? Number(params.get('lines')) : undefined,
      translucent: !params.has('solid'),
      tint: params.get('tint') ?? undefined,
      opacity: params.has('opacity') ? Number(params.get('opacity')) : undefined,
      compact: params.has('compact'),
      low: params.has('low'),
    });
  });
  const lookChanged = useRef(false);
  // "Type as I talk" (Settings → Dictation), shown and changed on the recording control.
  const [typeLive, setTypeLive] = useState(() => !tauri() && new URLSearchParams(window.location.search).has('typelive'));
  const shortcutFrom = (settings: unknown) => {
    const raw = (settings ?? {}) as {
      dictation_hotkey?: string;
      assistant_hotkey?: string;
      control_hotkey?: string;
      clipboard_hotkey?: string;
      screenshots_hotkey?: string;
      downloads_hotkey?: string;
      note_hotkey?: string;
      overview_hotkey?: string;
      screen_hotkey?: string;
      toggle_hotkey?: string;
      type_as_you_talk?: boolean;
    };
    setShortcut(raw.dictation_hotkey ? prettyAccel(raw.dictation_hotkey) : '');
    setTalkShortcut(raw.assistant_hotkey ? prettyAccel(raw.assistant_hotkey) : '');
    setHideShortcut(raw.control_hotkey ? prettyAccel(raw.control_hotkey) : '');
    setClipShortcut(raw.clipboard_hotkey ? prettyAccel(raw.clipboard_hotkey) : '');
    setShotsShortcut(raw.screenshots_hotkey ? prettyAccel(raw.screenshots_hotkey) : '');
    setDownloadsShortcut(raw.downloads_hotkey ? prettyAccel(raw.downloads_hotkey) : '');
    setNoteShortcut(raw.note_hotkey ? prettyAccel(raw.note_hotkey) : '');
    setScreenShortcut(raw.screen_hotkey ? prettyAccel(raw.screen_hotkey) : '');
    setToggleShortcut(raw.toggle_hotkey ? prettyAccel(raw.toggle_hotkey) : '');
    setTypeLive(raw.type_as_you_talk === true);
  };
  const reloadShortcut = () => { void invoke('get_settings').then(shortcutFrom).catch(() => {}); };
  useEvent('hud:look', (payload) => { lookChanged.current = true; setLook(lookFrom(payload)); reloadShortcut(); });
  useEvent('hotkeys:changed', reloadShortcut);
  useEffect(() => {
    let disposed = false;
    const load = (attempt: number) => {
      void invoke('get_settings')
        .then((settings) => {
          if (disposed || !settings) return;
          shortcutFrom(settings);
          if (!lookChanged.current) setLook(lookFrom(settings));
        })
        .catch(() => { if (attempt < 4 && !disposed) window.setTimeout(() => load(attempt + 1), 500 * 2 ** attempt); });
    };
    if (tauri()) load(0);
    return () => { disposed = true; };
  }, []);
  // Settings may have changed it since: each recording starts from what is saved.
  useEffect(() => { if (recording && tauri()) reloadShortcut(); }, [recording]);
  return { shortcut, talkShortcut, hideShortcut, clipShortcut, shotsShortcut, downloadsShortcut, noteShortcut, screenShortcut, toggleShortcut, look, typeLive, setTypeLive };
}

/**
 * How dictations are written (Settings → Dictation on the account): the
 * drawer's tone row shows it as what is picked, and changes it. Read at
 * start (retried while the app is still starting), again whenever the
 * account or a project is changed from Settings or the row itself, and once
 * more for a finished dictation the server didn't say the tone of. A
 * finished dictation's own `written` outranks it where there is one.
 */
function useWriting(state: HudState | null): [Writing | null, (next: Writing | null) => void, boolean, (next: boolean, saved?: boolean) => void, { current: boolean }, { current: boolean }] {
  const [prefs, setPrefs] = useState<Writing | null>(browserPreviewWriting);
  // Whether an AI prompt carries the full transcript (Settings → Dictation). Off unless turned on.
  const [attach, setAttachShown] = useState(() => !tauri() && new URLSearchParams(window.location.search).has('attach'));
  // What the account last said, to go back to when a save fails.
  const savedAttach = useRef(attach);
  // The value the latest toggle asked for, so an older failed save doesn't undo it.
  const wantedAttach = useRef(attach);
  const setAttach = useCallback((next: boolean, saved?: boolean) => {
    setAttachShown(next);
    if (saved) { savedAttach.current = next; wantedAttach.current = next; }
  }, []);
  const [reload, setReload] = useState(0);
  const untold = state?.phase === 'done' && state.mode === 'audio' && !!state.sessionId && !state.written ? state.sessionId : null;
  useEvent('account:changed', () => setReload((n) => n + 1));
  useEffect(() => {
    if (!tauri()) return;
    let disposed = false;
    const load = (attempt: number) => {
      void invoke('account_call', { method: 'GET', path: '/api/me', body: null })
        .then((me) => {
          if (disposed) return;
          const raw = me as { dictationStyle?: unknown; dictationForAgents?: unknown; dictationAttachTranscript?: unknown } | null;
          const writing = writingFrom({ style: raw?.dictationStyle ?? 'natural', forAgents: raw?.dictationForAgents });
          if (writing) setPrefs({ style: writing.style, forAgents: writing.forAgents });
          if (raw) setAttach(raw.dictationAttachTranscript === true, true);
        })
        .catch(() => { if (attempt < 4 && !disposed) window.setTimeout(() => load(attempt + 1), 500 * 2 ** attempt); });
    };
    // A second look, for a dictation, is one try: it's a fallback, not a startup.
    load(reload || untold ? 4 : 0);
    return () => { disposed = true; };
  }, [reload, untold]);
  return [prefs, setPrefs, attach, setAttach, savedAttach, wantedAttach];
}

/**
 * A correction typed here or in the app the words went to reaches the
 * dictionary in the background: the control says so for a few seconds, in
 * leaf (or warn when it couldn't be saved).
 */
function useLearned(): { text: string; title?: string; tone: 'leaf' | 'warn' } | null {
  const [learned, setLearned] = useState<{ text: string; title?: string; tone: 'leaf' | 'warn' } | null>(browserPreviewLearned);
  useEvent('dictionary:learning', (payload) => {
    const event = payload as LearningEvent;
    const text = learnedLabel(event);
    if (text) setLearned({ text, tone: 'leaf', title: learnedPending(event)
      ? 'Suggested for your dictionary. It applies once you make the same fix again, or keep it in Settings → Dictionary.'
      : 'Saved to your dictionary' });
    else if (event.status === 'failed') setLearned({ text: 'Not saved to dictionary', title: event.message, tone: 'warn' });
  });
  useEffect(() => {
    if (!learned) return;
    const timer = window.setTimeout(() => setLearned(null), LEARNED_MS);
    return () => window.clearTimeout(timer);
  }, [learned]);
  return learned;
}

/** A press in the field that already has the cursor. Back from another app, WebKit
 *  may send no focus event for it, so the field asks for the keyboard itself. */
const stillFocused = (event: PointerEvent<HTMLElement>) => document.activeElement === event.currentTarget;

function Hud() {
  const [state, setState] = useState<HudState | null>(browserPreviewState);
  const [lowPos, setLowPos] = useState<boolean | null>(null);
  useEvent('hud:position', (payload) => {
    const low = (payload as { low?: unknown } | null)?.low;
    if (typeof low === 'boolean') setLowPos(low);
  });
  const [actionError, setActionError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const { shortcut, talkShortcut, hideShortcut, clipShortcut, shotsShortcut, downloadsShortcut, noteShortcut, screenShortcut, toggleShortcut, look: settingsLook, typeLive, setTypeLive } = useHudSettings(state?.phase === 'recording');
  // Idle Omni-Bar: unified Search + Ask AI + Quick Note + Capture menu + Image Drop/Paste.
  const [captureMenu, setCaptureMenu] = useState(() => !tauri() && new URLSearchParams(window.location.search).has('menu'));
  const [barStamp, setBarStamp] = useState<string | null>(null);
  // At rest the control is the note pill: a click starts a note, its dots
  // open the bar, and resting the pointer on it opens nothing. Rust folds the bar back
  // once the pointer has left it (`hud:rest`).
  const [expanded, setExpanded] = useState(() => !tauri() && new URLSearchParams(window.location.search).has('open'));
  useEvent('hud:rest', (payload) => { restKnown.current = true; setExpanded((payload as { expanded?: unknown } | null)?.expanded === true); });
  // The first state says how the window is now; after that `hud:rest` alone
  // does, so an older state arriving late can't fold or open the bar.
  const restKnown = useRef(false);
  useEffect(() => {
    if (restKnown.current || typeof state?.expanded !== 'boolean') return;
    restKnown.current = true;
    setExpanded(state.expanded);
  }, [state]);
  const mini = state?.phase === 'idle' && !expanded && !captureMenu;
  const foldTimer = useRef<number | null>(null);
  const openBar = useCallback((holdMs?: number) => {
    if (foldTimer.current !== null) { window.clearTimeout(foldTimer.current); foldTimer.current = null; }
    if (!tauri()) { setExpanded(true); return; }
    void invoke('hud_expand', { open: true, holdMs: holdMs ?? null }).then((opened) => setExpanded(opened === true)).catch(() => {});
  }, []);
  useEffect(() => () => { if (foldTimer.current !== null) window.clearTimeout(foldTimer.current); }, []);
  const [dragActive, setDragActive] = useState(() => !tauri() && new URLSearchParams(window.location.search).has('drag'));
  const [htmlDragActive, setHtmlDragActive] = useState(false);
  const omniFileRef = useRef<HTMLInputElement>(null);
  const barStampTimer = useRef<number | null>(null);
  const flashBarStamp = useCallback((label: string) => {
    setBarStamp(label);
    if (barStampTimer.current !== null) window.clearTimeout(barStampTimer.current);
    barStampTimer.current = window.setTimeout(() => { setBarStamp(null); barStampTimer.current = null; }, 2600);
  }, []);
  useEffect(() => () => { if (barStampTimer.current !== null) window.clearTimeout(barStampTimer.current); }, []);
  useEvent('hud:drag', (payload) => setDragActive(payload === true));
  // Something to read or a file on its way in opens the bar by itself, and
  // holds it open long enough to be read without the pointer on it.
  const wantsBar = dragActive || htmlDragActive || barStamp !== null || actionError !== null;
  useEffect(() => { if (mini && wantsBar) openBar(3000); }, [mini, wantsBar, openBar]);
  useEvent('hud:dropped', (payload) => {
    const res = payload as { added?: number; images?: number; error?: string | null } | null;
    if (res?.added && res.added > 0) {
      const imgs = res.images ?? 0;
      if (imgs === res.added) flashBarStamp(imgs === 1 ? 'Saved image' : `Saved ${imgs} images`);
      else flashBarStamp(res.added === 1 ? 'Saved file' : `Saved ${res.added} files`);
    } else if (res?.error) {
      setActionError(res.error);
    }
  });
  useEffect(() => {
    if (state?.phase && state.phase !== 'idle') setCaptureMenu(false);
  }, [state?.phase]);
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const marking = useMarking(browserPreviewMarking());
  const [editing, setEditing] = useState(false);
  const [pointer, setPointer] = useState<'away' | 'over' | 'left'>('away');
  // The finished dictation whose transcript drawer is open: hovering its pill opens it.
  const [peek, setPeek] = useState<string | null>(browserPreviewPeek);
  const [tone, setTone] = useState<ToneChange | null>(null);
  const [translation, setTranslation] = useState<TranslationChange | null>(null);
  // The language finder, open in place of the words while a language is being picked.
  const [finding, setFinding] = useState(false);
  // The ways a dictation is written, open in place of the words (the drawer), or under the recording controls with "Type as I talk".
  const [choosing, setChoosing] = useState(false);
  const [languageQuery, setLanguageQuery] = useState('');
  const [languageActive, setLanguageActive] = useState(0);
  const [recentLanguages, setRecentLanguages] = useState(loadRecentLanguages);
  const [prefs, setPrefs, attach, setAttach, savedAttach, wantedAttach] = useWriting(state);
  const peekDwell = useRef<number | null>(null);
  // Bumped (at most once a second) while the pointer moves over the control.
  const [pointerMoved, setPointerMoved] = useState(0);
  const lastPointerMove = useRef(0);
  // When the pointer came over the control, so moving it can't hold a result forever.
  const overSince = useRef(0);
  const learned = useLearned();
  const viewportHeight = useViewportHeight();
  const collapseRef = useRef<(() => void) | null>(null);
  const [draft, setDraft] = useState<{ sessionId: string | null; source: string | null; text: string } | null>(null);
  const [saveRevision, setSaveRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // `learn: false` is a tone rewrite: saved as the transcript, never taught to the dictionary.
  type Edit = { sessionId: string; text: string; live?: boolean; learn?: boolean };
  const pendingEdit = useRef<Edit | null>(null);
  const latestEdit = useRef<Edit | null>(null);
  const saveQueue = useRef<Promise<boolean>>(Promise.resolve(true));
  const flushEdit = (): Promise<boolean> => {
    const edit = pendingEdit.current;
    if (!edit) return saveQueue.current;
    pendingEdit.current = null;
    setSaving(true);
    setSaveError(null);
    const task = saveQueue.current.then(async () => {
      try {
        await liveUpdate.current.catch(() => {});
        await invoke('save_preview_transcript', edit);
        return true;
      } catch (error) {
        // Keep the latest correction available for retry; never silently dismiss it.
        if (latestEdit.current !== edit) return false;
        if (!pendingEdit.current) pendingEdit.current = edit;
        setSaveError(errMsg(error, 'Could not save transcript'));
        return false;
      }
    });
    saveQueue.current = task;
    void task.then(() => { if (saveQueue.current === task) { setSaving(false); setSaveRevision((revision) => revision + 1); } });
    return task;
  };
  useEffect(() => {
    if (!pendingEdit.current) return;
    const timer = window.setTimeout(() => { void flushEdit(); }, 350);
    return () => window.clearTimeout(timer);
  }, [draft]);
  const [imageSrc, setImageSrc] = useState<string | null>(null);
  // The Mac's own recognizer could not run for this recording: no live words.
  const [captionsOff, setCaptionsOff] = useState<string | null>(null);
  const retrySaveButton = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const selection = useRef({ start: 0, end: 0, direction: 'none' as 'forward' | 'backward' | 'none', scroll: 0 });
  type Selection = typeof selection.current;
  type UndoEntry = { source: string; text: string; selection: Selection };
  const editHistory = useRef<{ undo: UndoEntry[]; redo: UndoEntry[] }>({ undo: [], redo: [] });
  const typingGroup = useRef<{ source: string; end: number; at: number } | null>(null);
  const historyAction = useRef<(redo: boolean) => void>(() => {});
  const liveRevision = useRef(Date.now() * 1000);
  const nativeEditReady = useRef<Promise<void> | null>(null);
  const liveUpdate = useRef<Promise<unknown>>(Promise.resolve());
  const pendingLiveEdit = useRef<{ sessionId: string; source: string; text: string; revision: number } | null>(null);
  const [composition, setComposition] = useState<{ source: string; text: string } | null>(null);
  const lines = useLiveLines(state?.sessionId ?? null, Number.MAX_SAFE_INTEGER);
  const currentSession = useRef(state?.sessionId);
  currentSession.current = state?.sessionId;

  // hud:state subscribes before asking for the current state, so nothing
  // emitted in between is lost: it can't use `useEvent`, which hides when it
  // has registered.
  useEffect(() => {
    let disposed = false;
    let received = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      const off = await tauri()?.event?.listen('hud:state', (e) => {
        const next = e.payload as HudState;
        received = true;
        setActionError(null);
        setState(next);
        if (typeof next?.low === 'boolean') setLowPos(next.low);
      });
      if (disposed) { off?.(); return; }
      unlisten = off;
      const initial = await invoke('get_hud_state');
      if (!disposed && !received && initial) {
        const next = initial as HudState;
        setState(next);
        if (typeof next?.low === 'boolean') setLowPos(next.low);
      }
    })().catch(() => setActionError('Status unavailable'));
    return () => { disposed = true; unlisten?.(); };
  }, []);

  // What an agent has waiting for the person: the resting pill shows the
  // front one, and what is typed there is the reply to it.
  const [agentItems, setAgentItems] = useState<AgentItem[]>(() => {
    // Browser preview: ?agent=<what it asks>.
    const asks = tauri() ? null : new URLSearchParams(window.location.search).get('agent');
    return asks === null ? [] : [{ id: 1, session_id: 'preview', name: 'Claude Code', kind: 'question', summary: asks || 'Merge the fix now?', message: null }];
  });
  const takeAgents = useCallback((next: unknown) => {
    const items = (next as { items?: unknown } | null)?.items;
    if (Array.isArray(items)) setAgentItems(items as AgentItem[]);
  }, []);
  useEffect(() => { if (tauri()) void invoke('agents_state').then(takeAgents).catch(() => {}); }, [takeAgents]);
  useEvent('agents:state', takeAgents);
  const waiting = agentItems[0] ?? null;
  const [pillText, setPillText] = useState('');
  const [pillBusy, setPillBusy] = useState(false);
  const [pillSaid, setPillSaid] = useState<string | null>(null);
  const pillInput = useRef<HTMLInputElement>(null);
  const pillSaidTimer = useRef<number | null>(null);
  const sayOnPill = (words: string) => {
    if (pillSaidTimer.current !== null) window.clearTimeout(pillSaidTimer.current);
    setPillSaid(words);
    pillSaidTimer.current = window.setTimeout(() => { pillSaidTimer.current = null; setPillSaid(null); }, 1600);
  };
  useEffect(() => () => { if (pillSaidTimer.current !== null) window.clearTimeout(pillSaidTimer.current); }, []);
  const leavePill = () => {
    pillInput.current?.blur();
    if (tauri()) void invoke('release_hud_input').catch(() => {});
  };
  /** Enter on the pill: a reply to the agent that is waiting, else a note. ⌘Enter asks Eavesy. */
  const submitPill = (ask: boolean) => {
    const text = pillText.trim();
    if (!text || pillBusy) return;
    const done = (words: string) => { setPillText(''); sayOnPill(words); leavePill(); };
    if (!tauri()) { done(waiting ? 'Sent' : ask ? 'Asked' : 'Saved'); if (waiting) setAgentItems((items) => items.slice(1)); return; }
    setPillBusy(true);
    const sent = waiting
      ? (waiting.session_id.startsWith('remote:') ? invoke('agents_answer', { id: waiting.id, text }) : invoke('agents_send', { id: waiting.id, sessionId: waiting.session_id, text }))
          .then((how) => done(how === 'copied' ? 'Copied: paste it there' : 'Sent'))
      : ask
        ? invoke('hud_ask_eavesy', { text }).then(() => done('Asked'))
        : invoke('save_note', { text }).then(() => done('Saved'));
    void sent.catch((error) => setActionError(hudError(error, waiting ? 'Couldn’t send that reply' : 'Couldn’t save that note'))).finally(() => setPillBusy(false));
  };

  // A Talk that started as an answer to a Claude Code card: the pill says where
  // the words are going, since they won't be pasted into the app in front.
  const [answering, setAnswering] = useState<{ sessionId: string; name: string } | null>(() => {
    // Browser preview: ?hud=recording&reply=<session name>.
    const name = tauri() ? null : new URLSearchParams(window.location.search).get('reply');
    return name === null ? null : { sessionId: 'preview', name };
  });
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void tauri()?.event?.listen('hud:answering', (e) => setAnswering(e.payload as { sessionId: string; name: string }))
      .then((off) => { if (disposed) off?.(); else unlisten = off; });
    return () => { disposed = true; unlisten?.(); };
  }, []);

  // While Eavesy answers, the pill says what it's doing in your apps and can stop it.
  const [answeringNow, setAnsweringNow] = useState<{ line: string | null; hearing: string | null } | null>(() => {
    // Browser preview: ?hud=transcribing&eavesy&doing=<line>.
    const doing = tauri() ? null : new URLSearchParams(window.location.search).get('doing');
    return doing === null ? null : { line: doing || null, hearing: 'preview' };
  });
  useEvent('assistant:thread', (payload) => {
    const thread = payload as Pick<AssistantThread, 'busy' | 'apps' | 'hearing'>;
    setAnsweringNow(thread.busy ? { line: workingLine(thread.apps), hearing: thread.hearing ?? null } : null);
  });

  useEvent('recording:captions_status', (payload) => {
    const status = payload as { sessionId: string; live: boolean };
    setCaptionsOff(status.live ? null : status.sessionId);
  });

  // A stop hands the keyboard back to the user's app, so the paste lands
  // there; leaving the app does too. Either way this box is no longer typed in.
  // Rust already gave the keyboard back, so the blur this causes must not ask again.
  const releasedByRust = useRef(false);
  const releaseFromRust = () => {
    releasedByRust.current = true;
    try { editorRef.current?.blur(); } finally { releasedByRust.current = false; }
    setEditing(false);
  };
  useEvent('hud:release-editor', releaseFromRust);
  useEffect(() => {
    const release = () => {
      editorRef.current?.blur();
      setEditing(false);
      setFinding(false);
      setChoosing(false);
      if (captureMenu) {
        setCaptureMenu(false);
        if (tauri()) void invoke('hud_capture_menu', { open: false }).catch(() => {});
      }
      if (tauri()) void invoke('release_hud_input').catch(() => {});
    };
    window.addEventListener('blur', release);
    return () => window.removeEventListener('blur', release);
  }, [captureMenu]);
  // Done editing in a finished dictation's drawer (blur, Esc, a tone, Copy):
  // hand the keyboard back to the app the words went to. An older app without
  // the command just keeps it, as before.
  const releaseEditor = (sessionId: string | null | undefined): Promise<void> => {
    if (!tauri() || !sessionId) return Promise.resolve();
    try {
      return invoke('release_preview_editor', { sessionId }).then(() => {}, () => {});
    } catch {
      return Promise.resolve();
    }
  };

  const live = state?.phase === 'recording' && !!state.sessionId;

  useEffect(() => {
    if (state?.phase !== 'recording' && state?.phase !== 'prompt') return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [state?.phase]);
  const mic = useMicSignal(state?.sessionId ?? null, live && state?.mode === 'video' && !state.pausedAtMs, now);
  // The count before a screen recording: `startedAtMs` is when it ends.
  const countingTo = state?.phase === 'recording' && state.mode === 'video' && !state.sessionId ? state.startedAtMs ?? null : null;
  useEffect(() => {
    if (countingTo === null) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(id);
  }, [countingTo]);
  // A screen recording has one row: an error there gives it back after a moment.
  const videoError = !!actionError && state?.phase === 'recording' && state.mode === 'video';
  useEffect(() => {
    if (!videoError) return;
    const timer = window.setTimeout(() => setActionError(null), IDLE_ERROR_MS);
    return () => window.clearTimeout(timer);
  }, [videoError, actionError]);
  // How the screen recording went, kept for the pill it leaves when it stops.
  const videoFacts = useRef<{ sessionId: string; seconds: number; highlights: number } | null>(null);

  // Errors show in the phase's own status slot, never in place of its controls.
  // The idle pill has no slot to spare, so there it stands in for the capture
  // buttons for a moment and Talk comes back.
  const act = (cmd: string, args?: Record<string, unknown>): Promise<boolean> => {
    setActionError(null);
    return invoke(cmd, args).then(() => true, (error: unknown) => {
      setActionError(hudError(error, 'Couldn’t do that. Try again?'));
      return false;
    });
  };
  const idleError = !!actionError && (!state || state.phase === 'idle');
  useEffect(() => {
    if (!idleError) return;
    const timer = window.setTimeout(() => setActionError(null), IDLE_ERROR_MS);
    return () => window.clearTimeout(timer);
  }, [idleError, actionError]);

  // One stop per recording, even if Stop is clicked again while it waits. The
  // ref answers at once; the state only greys the button. A stop that worked
  // keeps it greyed until the HUD moves on; one that failed can be tried again.
  const stoppingRef = useRef<string | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);
  /** The save of a Write choice made while recording, and whether Type live is being switched. */
  const writeSave = useRef<Promise<unknown>>(Promise.resolve());
  const typeLiveBusy = useRef(false);
  const stopRecording = (sessionId: string | null | undefined) => {
    if (!sessionId || stoppingRef.current === sessionId) return;
    stoppingRef.current = sessionId;
    setStopping(sessionId);
    // A Write choice still being saved is how this dictation should be written.
    void within(Promise.all([liveUpdate.current, writeSave.current]), LIVE_EDIT_WAIT_MS)
      .then((settled) => {
        if (!settled) console.warn('Stopping before the last live correction reached the app');
        return act('stop_capture', { sessionId });
      })
      .then((stopped) => {
        if (stopped || stoppingRef.current !== sessionId) return;
        stoppingRef.current = null;
        setStopping(null);
      });
  };
  useEffect(() => {
    if (stoppingRef.current && (stoppingRef.current !== state?.sessionId || state?.phase !== 'recording')) {
      stoppingRef.current = null;
      setStopping(null);
    }
  }, [state?.sessionId, state?.phase]);

  // Cancel throws the recording away. Past a short note it asks first: the
  // first click turns the × into Discard, which goes back if it isn't clicked.
  const [discarding, setDiscarding] = useState<string | null>(null);
  useEffect(() => {
    if (!discarding) return;
    const timer = window.setTimeout(() => setDiscarding(null), DISCARD_CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [discarding]);
  const cancelRecording = (sessionId: string | null | undefined, elapsedSec: number) => {
    if (!sessionId || stoppingRef.current === sessionId) return;
    if (elapsedSec >= DISCARD_ASKS_AFTER_SEC && discarding !== sessionId) { setDiscarding(sessionId); return; }
    setDiscarding(null);
    stoppingRef.current = sessionId;
    setStopping(sessionId);
    void act('cancel_capture', { sessionId }).then((cancelled) => {
      if (cancelled || stoppingRef.current !== sessionId) return;
      stoppingRef.current = null;
      setStopping(null);
    });
  };

  const copy = (cmd: string, args: Record<string, unknown>) => {
    setActionError(null);
    setCopying(true);
    void invoke(cmd, args)
      .then(() => setCopied(true))
      .catch((error: unknown) => setActionError(hudError(error, 'Couldn’t copy it')))
      .finally(() => setCopying(false));
  };

  const readyToCapture = async (mode: 'audio' | 'meeting' | 'video' | 'image'): Promise<boolean> => {
    const setup = (await invoke('get_setup_status')) as { completed?: boolean } | undefined;
    if (setup && !setup.completed) {
      await invoke('show_setup');
      return false;
    }
    const needsScreen = mode !== 'audio';
    const needsMic = mode !== 'image';
    const perms = (await invoke('check_permissions', { needScreen: needsScreen, prompt: true })) as
      | { mic: boolean; screen: boolean }
      | undefined;
    if (perms && ((needsMic && !perms.mic) || (needsScreen && !perms.screen))) {
      setActionError(needsMic && !perms.mic ? 'Microphone access is off' : 'Screen Recording access is off');
      await invoke('show_setup');
      return false;
    }
    return true;
  };

  const startRecording = async (mode: 'audio' | 'meeting' | 'video' | 'image' = 'audio') => {
    if (starting) return;
    setStarting(true);
    setActionError(null);
    try {
      // Talk is microphone only; Meeting records both sides of a call, which needs Screen Recording.
      if (!(await readyToCapture(mode))) return;
      if (mode === 'image') await invoke('capture_screenshot');
      else if (mode === 'video') await invoke('start_screen_capture', { mic: true });
      else if (mode === 'meeting') await invoke('start_capture', { source: 'mixed' });
      else await invoke('start_capture', { source: 'mic', dictation: true });
    }
    catch (error) {
      const message = hudError(error, mode === 'image' ? 'Could not take the screenshot' : 'Could not start recording');
      setActionError(message);
      void invoke('show_notice', { title: mode === 'image' ? "Eavesy couldn't take the screenshot" : "Eavesy couldn't start recording", body: message }).catch(() => {});
    }
    finally { setStarting(false); }
  };

  const screenshot = state?.phase === 'done' && state.mode === 'image' && !!state.sessionId;

  // One rewrite at a time, and only while its drawer is up. The ref is both
  // the busy guard (it answers at once, unlike the state) and the request's
  // token: dropping it (collapse, ×, Esc, a new recording) makes a rewrite
  // that comes back later change nothing in the user's app.
  const toneRequest = useRef<number | null>(null);
  const toneSeq = useRef(0);
  const toneBefore = useRef<ToneChange | null>(null);
  const translateRequest = useRef<number | null>(null);
  const translationBefore = useRef<TranslationChange | null>(null);
  const cancelRestyle = () => {
    setFinding(false);
    if (translateRequest.current !== null) {
      translateRequest.current = null;
      setTranslation((now) => now?.busy ? translationBefore.current : now);
    }
    if (toneRequest.current === null) return;
    toneRequest.current = null;
    setTone((now) => now?.busy ? toneBefore.current : now);
  };

  // The options belong to the recording (or the result) they were opened on.
  useEffect(() => { setChoosing(false); }, [state?.phase, state?.sessionId]);
  useEffect(() => { setCopied(false); setEditing(false); setPointer('away'); cancelPeekDwell(); toneRequest.current = null; setTone(null); translateRequest.current = null; setTranslation(null); setFinding(false); setComposition(null); nativeEditReady.current = null; if (!pendingEdit.current) setSaveError(null); pendingLiveEdit.current = null; editorRef.current?.blur(); editHistory.current = { undo: [], redo: [] }; typingGroup.current = null; }, [state?.sessionId]);

  useEffect(() => {
    setImageSrc(null);
    if (!screenshot || !state?.sessionId) return;
    let cancelled = false;
    void invoke('capture_media', { id: state.sessionId })
      .then((path) => {
        const src = typeof path === 'string' ? tauri()?.core?.convertFileSrc?.(path) ?? path : null;
        if (!cancelled) setImageSrc(src);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [screenshot, state?.sessionId]);

  const peeking = !!state?.sessionId && peek === state.sessionId;
  // Words being corrected, or a correction that didn't save, keep the drawer
  // open: folding them into a stamp would hide the editor or the Retry.
  const ownTone = tone && tone.sessionId === state?.sessionId ? tone : null;
  const ownTranslation = translation && translation.sessionId === state?.sessionId ? translation : null;
  const rewriting = !!ownTone?.busy || !!ownTranslation?.busy;
  const keepDrawer = !!state?.sessionId && (editing || saving || !!saveError || rewriting || finding || choosing);
  // With the words shown after dictation (the default), a pasted or copied
  // dictation opens straight into its drawer; Not pasted keeps its Allow pill.
  const finished = state ? receiptFor(state) : null;
  const opensItself = !!state?.opensItself && finished !== null;
  // Talking to Eavesy always shows your words as you say them (`size_for` in hud.rs).
  const eavesy = state?.mode === EAVESY_MODE;
  // This Talk's words go to an agent's card, not the app in front.
  const replying = !eavesy && !!state?.sessionId && answering?.sessionId === state.sessionId ? answering : null;
  // A capture happens in the pill the control rests as, whatever the bar at rest looks like (`size_for_mode` in hud.rs).
  const inPill = !!state && state.phase !== 'idle';
  const look: Look = { ...settingsLook, lines: eavesy && settingsLook.lines === 0 ? 1 : settingsLook.lines, compact: settingsLook.compact || inPill };
  // Drawn only once the window has room for it: until then the words stay a stamp on the pill.
  const rowOnly = viewportHeight !== null && viewportHeight < ROOM_FOR_WORDS;
  const drawer = (peeking || keepDrawer || opensItself) && !rowOnly;
  // A meeting's transcript, opened from its pill; shut again for the next meeting.
  const [meetingOpen, setMeetingOpen] = useState(() => !tauri() && new URLSearchParams(window.location.search).has('transcript'));
  const recordsMeeting = state?.phase === 'recording' && state.mode === 'meeting';
  useEffect(() => { if (!recordsMeeting && tauri()) setMeetingOpen(false); }, [recordsMeeting]);
  const toggleMeeting = () => {
    const next = !meetingOpen;
    if (!tauri()) { setMeetingOpen(next); return; }
    void invoke('hud_meeting_open', { open: next }).then((opened) => setMeetingOpen(opened === true)).catch(() => {});
  };
  const wanted = state ? sizeFor(state, look.lines, drawer, meetingOpen) : 'pill';
  // Live words with no room under the controls yet: the controls alone, as with live words off.
  // In a window still the resting pill's height, the pill's own row.
  const size: Size = rowOnly && (wanted === 'wide' || wanted === 'bar') && (state?.phase === 'recording' || state?.phase === 'transcribing')
    ? viewportHeight !== null && viewportHeight >= BAR_ROW ? 'bar' : 'pill'
    : wanted;
  // Otherwise, until its drawer is opened, a finished dictation is just a stamp on the pill.
  const receipt = state && !drawer ? finished : null;
  // Pointer movement must not restart a successful paste receipt's timer.
  const holdPointer = receipt === 'pasted' ? 'away' : pointer;
  const holdMovement = receipt === 'pasted' ? 0 : pointerMoved;

  useEffect(() => {
    if (!state || editing || finding || choosing || saving || saveError || rewriting || pendingEdit.current || !HELD_PHASES.includes(state.phase)) return;
    // Only a screen recording makes Copy wait. One still waiting must not hold the next capture's result.
    const copy = copying && state.phase === 'done' && state.mode === 'video' ? 'waiting' : copied ? 'copied' : null;
    const hold = holdMs(state.phase, holdPointer, overSince.current, Date.now(), receipt, state.phase === 'saved' && !!state.notice, copy);
    if (hold === null) return;
    const sessionId = state.sessionId;
    const timeout = window.setTimeout(() => {
      if (tauri()) void invoke('dismiss_hud', { sessionId }).catch(() => {});
      else setState({ ...state, phase: 'idle', message: null, notice: null });
    }, hold);
    return () => window.clearTimeout(timeout);
  }, [state?.phase, state?.sessionId, holdPointer, holdMovement, editing, finding, choosing, saving, saveError, draft, saveRevision, receipt, rewriting, state?.mode, state?.notice, copying, copied]);

  const cancelPeekDwell = () => {
    if (peekDwell.current !== null) window.clearTimeout(peekDwell.current);
    peekDwell.current = null;
  };
  useEffect(() => cancelPeekDwell, []);
  // The window takes the drawer's size first, so the words never render squeezed into the pill.
  const showDrawer = (sessionId: string) => invoke('peek_hud', { sessionId, open: true }).catch(() => {}).finally(() => {
    if (currentSession.current === sessionId) setPeek(sessionId);
  });
  const openPeek = () => {
    const sessionId = state?.sessionId;
    if (receipt === 'pasted' || !sessionId || peekDwell.current !== null) return;
    peekDwell.current = window.setTimeout(() => { peekDwell.current = null; void showDrawer(sessionId); }, PEEK_DWELL_MS);
  };
  // Words being edited keep their drawer, and Rust has to know that before it
  // sizes the next phase: tell it as soon as they are (even live, while
  // recording), so Done arrives already sized as the drawer.
  const editingLiveWords = !!state?.sessionId && state.mode !== 'video' && (state.phase === 'recording' || state.phase === 'transcribing')
    && editing && draft?.sessionId === state.sessionId;
  const pinDrawer = editingLiveWords || (keepDrawer && state?.phase === 'done' && !!receiptFor(state));
  useEffect(() => {
    if (pinDrawer && !peeking && state?.sessionId) void showDrawer(state.sessionId);
  }, [pinDrawer, peeking, state?.sessionId]);

  // Once the new shape is on screen, let the native shadow take it: at the
  // second frame (the first lays it out, the second has painted it), and
  // again a moment later in case frames are stalled or a slow resize landed
  // after them. Recomputing the shadow twice is harmless; too early is not.
  const phaseKey = state ? `${isOpening(state) ? 'starting' : state.phase}:${size}${mini ? ':rest' : ''}` : '';
  const shape = phaseKey && `${phaseKey}:${look.lines}`;
  useEffect(() => {
    if (!tauri() || !shape) return;
    // `rest`: the capsule is what was painted. A fold waits to hear it
    // before the window shrinks around the capsule.
    const send = () => { void invoke('hud_painted', { rest: mini }).catch(() => {}); };
    let second = 0;
    const first = window.requestAnimationFrame(() => { second = window.requestAnimationFrame(send); });
    const settled = window.setTimeout(send, 500);
    return () => { window.cancelAnimationFrame(first); window.cancelAnimationFrame(second); window.clearTimeout(settled); };
    // `mini` is part of `shape`: it never changes without it.
  }, [shape, mini]);
  // Alternating `swap` restarts the content's fade-in on every change of
  // phase (not of line count mid-recording). Set before paint.
  const [swap, setSwap] = useState(0);
  useLayoutEffect(() => { if (phaseKey) setSwap((n) => n + 1); }, [phaseKey]);

  // In a browser the page stands in for the window: give it the window's size.
  useEffect(() => {
    if (tauri()) return;
    const live = state?.phase === 'recording' || state?.phase === 'transcribing';
    // Same as `live_size` and `size_for_mode` in hud.rs.
    const restSize: [number, number] = state?.phase !== 'idle' ? MINI_SIZE : look.compact ? [300, 36] : [548, 46];
    const [pillWidth, pillHeight] = size === 'pill'
      ? restSize
      : size === 'wide' && live
        ? [400, 62 + 20 * look.lines]
        : PREVIEW_SIZES[size];
    const width = mini ? MINI_SIZE[0] : look.compact ? pillWidth : restSize[0];
    const rest = mini ? MINI_SIZE[1] : look.compact ? pillHeight : pillHeight <= restSize[1] ? restSize[1] : pillHeight + TALLER_ROW;
    const height = choosing && state?.phase === 'recording'
      ? OPTIONS_HEIGHT + (look.compact ? 0 : TALLER_ROW)
      : captureMenu && state?.phase === 'idle'
        ? CAPTURE_MENU_HEIGHT
        : rest;
    const root = document.getElementById('root');
    if (root) Object.assign(root.style, { width: `${width}px`, height: `${height}px`, margin: '28px auto 0' });
    document.body.style.background = 'linear-gradient(160deg, #e9e4dc, #cfd6dd)';
    document.body.style.minHeight = '100vh';
  }, [size, look.lines, look.compact, state?.phase, choosing, captureMenu, mini]);

  const snapshotWords = lines.map((line) => line.text).join(' ');
  const heard = snapshotWords || PREVIEW_WORDS;
  const source = state?.phase === 'done' ? state.message?.trim() || heard : heard;
  const ownDraft = draft?.sessionId === state?.sessionId ? draft : null;
  const words = useMemo(() => ownDraft ? ownDraft.source === null ? ownDraft.text : mergeTranscript({ source: ownDraft.source, text: ownDraft.text }, source) : source, [ownDraft, source]);

  // Live words follow the newest; a finished dictation in the drawer reads from its start.
  const reading = state?.phase === 'done';
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (document.activeElement === editor) {
      const saved = selection.current;
      editor.setSelectionRange(saved.start, saved.end, saved.direction);
      editor.scrollTop = saved.scroll;
    } else editor.scrollTop = reading ? 0 : editor.scrollHeight;
    markMore(editor);
  }, [words, state?.sessionId, reading, peek]);

  useEffect(() => {
    const handle = (event: InputEvent) => {
      if (event.isComposing || event.target !== editorRef.current || !['historyUndo', 'historyRedo'].includes(event.inputType)) return;
      event.preventDefault(); historyAction.current(event.inputType === 'historyRedo');
    };
    document.addEventListener('beforeinput', handle);
    return () => document.removeEventListener('beforeinput', handle);
  }, []);

  // A live draft cannot be written to history until capture registers its
  // recording folder. Flush the full merged result when capture completes.
  useEffect(() => {
    if (composition || state?.phase !== 'done' || !state.sessionId || !ownDraft || ownDraft.source === null) return;
    const edit = { sessionId: state.sessionId, text: words, live: true };
    latestEdit.current = edit; pendingEdit.current = edit;
    setDraft({ ...edit, source: null });
  }, [state?.phase, state?.sessionId, ownDraft, words, composition]);

  // Esc collapses a finished result to the pill; inside the editor it only leaves the editor.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      collapseRef.current?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!state) return null;

  const opening = isOpening(state);
  const video = state.mode === 'video';
  const editable = !!source || !!ownDraft;
  const notice = state.notice ?? null;
  const notPasted = !!notice?.includes('Accessibility');
  const draftKept = state.receipt === 'kept';
  const busy = starting || state.phase === 'transcribing';
  const keys = eavesy ? talkShortcut : shortcut;
  const kbd = keys ? ` (${keys})` : '';
  const learnedStamp = learned && <Stamp tone={learned.tone} fit title={learned.title}>{learned.text}</Stamp>;

  const quickNote = () => {
    closeCaptureMenu();
    if (tauri()) void invoke('spotlight_show', { query: null, mode: 'note' }).catch(() => setActionError('Couldn’t open Quick note'));
    else flashBarStamp('Quick note');
  };
  const pressSurface = (e: MouseEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button, textarea, input, .ctl-omni, .ctl-below')) return;
    const origin = { x: e.screenX, y: e.screenY };
    const cleanup = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    const move = (ev: globalThis.MouseEvent) => {
      if (Math.hypot(ev.screenX - origin.x, ev.screenY - origin.y) < 4) return;
      cleanup();
      void invoke('plugin:window|start_dragging', { label: 'hud' }).catch(() => {});
    };
    // Only a press that did not become a drag gets here: `move` takes this
    // listener away when it starts one.
    const up = () => {
      cleanup();
      // A click on the pill at rest puts the cursor in its field; on the bar it opens Eavesy.
      if (mini) pillInput.current?.focus(); else act('show_launcher');
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const hide = () => {
    cancelRestyle();
    void flushEdit()
      .then((saved) => saved ? invoke('dismiss_hud', { sessionId: state.sessionId }).then(() => invoke('close_hud')) : window.requestAnimationFrame(() => retrySaveButton.current?.focus()))
      .catch((error) => setActionError(hudError(error, 'Couldn’t hide it')));
  };
  // Beside a collapse button it would be a second, near-identical way out: the command bar keeps it for rest.
  const close = (look.compact || state.phase === 'idle') && (
    <button type="button" onClick={hide} aria-label="Hide Eavesy" title="Hide Eavesy (reopen it from the menu bar)" className="ctl-btn ctl-icon"><X className="h-3.5 w-3.5" /></button>
  );
  const collapse = () => {
    cancelRestyle();
    void flushEdit()
      .then((saved) => {
        if (!saved) return window.requestAnimationFrame(() => retrySaveButton.current?.focus());
        if (tauri()) return invoke('dismiss_hud', { sessionId: state.sessionId });
        setState({ ...state, phase: 'idle', message: null, notice: null });
      })
      .catch((error) => setActionError(hudError(error, 'Couldn’t put it away')));
  };
  collapseRef.current = ['done', 'saved', 'failed'].includes(state.phase) ? collapse : null;
  const collapseButton = (
    <button type="button" onClick={collapse} aria-label="Collapse to the pill" title="Collapse to the pill (esc)" className="ctl-btn ctl-icon"><Minus className="h-3.5 w-3.5" /></button>
  );
  // On the command bar it has its own slot at the end of the row (`putAway`).
  const minimize = look.compact && collapseButton;
  // The result's own capture, not wherever the panel was left.
  const openCapture = () => void (state.sessionId ? act('show_capture', { id: state.sessionId }) : act('show_launcher'));
  // On the command bar Home is always there, so a second way to the captures would only repeat it.
  const history = look.compact && (
    <button type="button" onClick={openCapture} aria-label="Open capture history" title="Capture history" className="ctl-btn ctl-icon"><History className="h-3.5 w-3.5" /></button>
  );
  const copyWords = (
    <button type="button" className="ctl-btn" onClick={() => { copy('copy_text', { text: words }); if (state.phase === 'done') void releaseEditor(state.sessionId); }}>{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? 'Copied' : 'Copy'}</button>
  );

  const prepareNativeEditor = (sessionId: string) => {
    const ready = invoke('focus_preview_editor', { sessionId }).then(revision => {
      if (currentSession.current === sessionId && typeof revision === 'number') liveRevision.current = Math.max(liveRevision.current, revision);
    });
    nativeEditReady.current = ready;
    void ready.catch(error => {
      // A transient focus failure must not poison every subsequent edit. Retry
      // initialization on the next keystroke or explicit Retry save.
      if (nativeEditReady.current === ready) nativeEditReady.current = null;
      if (currentSession.current === sessionId && pendingLiveEdit.current) setSaveError(errMsg(error, 'Could not focus transcript editor'));
    });
    return ready;
  };
  const sendLiveEdit = () => {
    if (!pendingLiveEdit.current || pendingLiveEdit.current.sessionId !== currentSession.current) return;
    const edit = { ...pendingLiveEdit.current };
    const sessionId = edit.sessionId;
    const ready = nativeEditReady.current ?? prepareNativeEditor(sessionId);
    const update = ready.then(() => {
      if (currentSession.current !== sessionId) return;
      edit.revision = ++liveRevision.current;
      return invoke('update_live_preview_edit', edit);
    });
    const task = Promise.all([liveUpdate.current.catch(() => {}), update]).then(() => {});
    liveUpdate.current = task;
    void task.then(() => { if (currentSession.current === sessionId && liveUpdate.current === task) setSaveError(null); }, error => {
      if (currentSession.current === sessionId && liveUpdate.current === task) setSaveError(errMsg(error, 'Could not keep live correction'));
    });
  };
  const changeText = (text: string, base = source, record = true, before = selection.current, inputType?: string) => {
    if (!state.sessionId) return;
    // Typed over a rewrite: that's now the words, and the next tone starts
    // from them. The row keeps showing the tone picked.
    if (ownTone && !ownTone.busy && ownTone.base !== null) setTone({ ...ownTone, base: null, landed: null });
    if (ownTranslation && !ownTranslation.busy && ownTranslation.base !== null) setTranslation({ ...ownTranslation, base: null, landed: null });
    if (record) {
      const typed = inputType === 'insertText' && before.start === before.end && text.length === words.length + 1;
      const group = typingGroup.current;
      if (!typed || !group || group.source !== source || group.end !== before.end || Date.now() - group.at > 700) {
        editHistory.current.undo.push({ source, text: words, selection: { ...before } });
        if (editHistory.current.undo.length > 200) editHistory.current.undo.shift();
      }
      typingGroup.current = typed ? { source, end: selection.current.end, at: Date.now() } : null;
      editHistory.current.redo = [];
    }
    const editingLive = state.phase === 'recording' || state.phase === 'transcribing';
    setDraft({ sessionId: state.sessionId, source: editingLive ? base : null, text });
    if (editingLive) {
      // Send immediately, before a global Stop can begin its final paste.
      pendingLiveEdit.current = { sessionId: state.sessionId, source: base, text, revision: ++liveRevision.current };
      sendLiveEdit();
    } else {
      const edit = { sessionId: state.sessionId, text };
      latestEdit.current = edit; pendingEdit.current = edit;
    }
    setCopied(false);
  };
  historyAction.current = redo => {
    const from = redo ? editHistory.current.redo : editHistory.current.undo;
    const to = redo ? editHistory.current.undo : editHistory.current.redo;
    const entry = from.pop();
    if (!entry) return;
    to.push({ source, text: words, selection: { ...selection.current } });
    typingGroup.current = null;
    selection.current = entry.selection;
    changeText(mergeTranscript(entry, source), source, false);
  };
  const rememberSelection = (editor: HTMLTextAreaElement) => {
    selection.current = { start: editor.selectionStart, end: editor.selectionEnd, direction: editor.selectionDirection, scroll: editor.scrollTop };
  };
  // The editor only draws where the window was sized for words (never into a
  // 36–40px pill, bar or receipt).
  const roomForWords = size === 'wide' || size === 'result';
  const transcriptEditor = (hint?: string) => roomForWords && <textarea
    onScrollCapture={(event) => markMore(event.currentTarget)}
    ref={editorRef}
    aria-label="Edit transcript preview"
    className="ctl-words ctl-editor"
    value={composition?.text ?? words}
    placeholder={hint}
    spellCheck
    readOnly={!state.sessionId || rewriting}
    onFocus={() => {
      if (!state.sessionId) return;
      setEditing(true);
      void prepareNativeEditor(state.sessionId);
    }}
    onPointerDown={(event) => {
      if (!state.sessionId || !stillFocused(event)) return;
      setEditing(true);
      void prepareNativeEditor(state.sessionId);
    }}
    onBlur={() => {
      setEditing(false);
      if (state.phase !== 'done') return;
      void flushEdit();
      // Esc, or a click elsewhere in the control, hands the keyboard back to
      // the app. Not when another app took it (the window lost focus) or when
      // Rust released the editor itself: that would pull the user back.
      if (releasedByRust.current) return;
      const sessionId = state.sessionId;
      window.setTimeout(() => { if (document.hasFocus() && editorRef.current !== document.activeElement) void releaseEditor(sessionId); }, 0);
    }}
    onSelect={event => rememberSelection(event.currentTarget)}
    onScroll={event => { selection.current.scroll = event.currentTarget.scrollTop; }}
    onChange={event => {
      const before = selection.current;
      rememberSelection(event.currentTarget);
      if (composition) setComposition({ ...composition, text: event.target.value });
      else changeText(event.target.value, source, true, before, (event.nativeEvent as InputEvent).inputType);
    }}
    onCompositionStart={event => setComposition({ source, text: event.currentTarget.value })}
    onCompositionEnd={event => {
      rememberSelection(event.currentTarget);
      changeText(mergeTranscript({ source: composition?.source ?? source, text: event.currentTarget.value }, source));
      setComposition(null);
    }}
    onKeyDown={event => {
      if (!event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey) && !event.altKey && ['z', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault(); historyAction.current(event.shiftKey || event.key.toLowerCase() === 'y'); return;
      }
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); } }}
  />;

  // The tone row is the dictation setting itself (Settings → Dictation): a
  // change is kept first, for every dictation to come, then this one is
  // rewritten to match. The rewrite starts from the words as pasted (so
  // tones don't compound; picking the tone they were written in puts them
  // back without asking the server), goes where the words went, and is
  // saved as the transcript without teaching the dictionary: a rewrite isn't
  // a correction.
  const row = toneRow(state.written, prefs, ownTone);
  const picked = row.picked;
  // Kept on the account, or on the project when the tone is the project's own.
  const keep = async (next: Writing): Promise<{ ok: boolean; error?: unknown }> => {
    const project = state.written?.projectId ?? null;
    const before = prefs;
    if (!project) setPrefs(next);
    if (!tauri()) return { ok: true };
    try {
      await invoke('account_call', { method: 'PATCH', path: project ? `/api/projects/${project}` : '/api/me', body: { dictationStyle: next.style, dictationForAgents: next.forAgents } });
      return { ok: true };
    } catch (error) {
      if (!project) setPrefs(before);
      return { ok: false, error };
    }
  };
  // While recording there are no words to rewrite yet: the choice is kept,
  // and this dictation is written that way when it stops.
  const pickWhileRecording = async (next: Writing) => {
    if (sameWriting(next, prefs ?? PLAIN)) return;
    setActionError(null);
    // One after another: the choice made last is the one saved last.
    const save = writeSave.current.then(() => keep(next));
    writeSave.current = save;
    const { ok, error } = await save;
    if (!ok) setActionError(hudError(error, 'Couldn’t change how it’s written. Try again?'));
  };
  // Attach transcript: kept on the account, in turn with the tone's saves.
  const toggleAttach = async () => {
    const next = !attach;
    wantedAttach.current = next;
    setAttach(next);
    setActionError(null);
    if (!tauri()) return;
    const save = writeSave.current.then(() => invoke('account_call', { method: 'PATCH', path: '/api/me', body: { dictationAttachTranscript: next } }).then(() => true, () => false));
    writeSave.current = save;
    if (await save) { savedAttach.current = next; return; }
    setActionError('Couldn’t change that. Try again?');
    // Back to what the account holds, unless a later toggle has moved on since: its own save says how it went.
    if (wantedAttach.current === next) { wantedAttach.current = savedAttach.current; setAttach(savedAttach.current); }
  };
  const change = async (next: Writing) => {
    const sessionId = state.sessionId;
    const todo = needsRewrite(next, row);
    if (!sessionId || toneRequest.current !== null || translateRequest.current !== null || todo === 'none') return;
    setActionError(null);
    // Tidied words can't be turned back into every word as it was said:
    // kept for the dictations to come, with these as they are.
    if (next.style === 'verbatim' && todo === 'rewrite') {
      const token = ++toneSeq.current;
      toneRequest.current = token;
      const { ok, error } = await keep(next).finally(() => { if (toneRequest.current === token) toneRequest.current = null; });
      if (currentSession.current !== sessionId) return;
      if (ok) setTone({ sessionId, base: ownTone?.base ?? words, from: row.from, pick: next.style, forAgents: false, busy: false, landed: null });
      setActionError(ok ? 'Kept for next time. These words stay as they are' : hudError(error, 'Couldn’t change how it’s written. Try again?'));
      return;
    }
    const token = ++toneSeq.current;
    toneRequest.current = token;
    const wanted = () => toneRequest.current === token && currentSession.current === sessionId;
    const base = ownTone?.base ?? words;
    toneBefore.current = ownTone;
    setTone({ sessionId, base, from: row.from, pick: next.style, forAgents: next.forAgents, busy: true, landed: null });
    // Once the tone is kept it is the setting, whatever happens to this
    // dictation's words after: a drawer put away mid-change (cancelRestyle
    // reverted the row to the old tone) still shows what was saved, over
    // words that are in whatever tone they were (`from`) or just landed.
    const settled = (landed: 'replaced' | 'copied' | null) => setTone((now) =>
      currentSession.current === sessionId ? { sessionId, base, from: row.from, pick: next.style, forAgents: next.forAgents, busy: false, landed } : now);
    let kept = false;
    try {
      let text = '';
      let landed: 'replaced' | 'copied' = 'copied';
      try {
        kept = (await keep(next)).ok;
        if (!kept) throw new Error('not kept');
        if (!wanted()) { settled(null); return; }
        // The rewrite goes where the words went, so that app needs the keyboard back first.
        const released = releaseEditor(sessionId);
        text = todo === 'restore' ? base
          : !tauri() ? (next.forAgents ? PREVIEW_FOR_AGENTS : next.style === 'natural' || next.style === 'verbatim' ? base : PREVIEW_REWRITES[next.style])
          : String(await invoke('restyle_dictation', { sessionId, text: base, style: next.style, forAgents: next.forAgents }));
        await within(released, 500);
        if (!wanted()) { settled(null); return; }
        landed = tauri() ? (await invoke('replace_dictation', { sessionId, text })) === 'replaced' ? 'replaced' : 'copied' : 'replaced';
      } catch (error) {
        // Keeping, the rewrite or putting it in place failed: the words are as they were.
        if (!wanted()) { if (kept) settled(null); return; }
        const outcome = changeOutcome(kept, false);
        setTone((now) => now?.sessionId === sessionId ? outcome.revert ? toneBefore.current : { ...now, busy: false, landed: null } : now);
        setActionError(kept ? outcome.say : hudError(error, outcome.say ?? ''));
        return;
      }
      // The words are in the app now. What follows is bookkeeping, outside
      // that catch so that nothing here is ever reported as a failed rewrite
      // (a save failure shows Retry save on its own; anything else leaves
      // the row settled with the words as they are, through the finally).
      // Saved through the same queue as a typed correction, so an older
      // unsaved edit can't land on top of the rewrite, and even if the
      // drawer was put away meanwhile: history keeps what's in the app.
      const edit: Edit = { sessionId, text, learn: false };
      latestEdit.current = edit; pendingEdit.current = edit;
      void flushEdit();
      if (!wanted()) { settled(landed); return; }
      setDraft({ sessionId, source: null, text });
      setCopied(false);
      setTone((now) => now?.sessionId === sessionId ? { ...now, busy: false, landed } : now);
      // Rewritten in a new tone: "Original" can't go back past that.
      setTranslation((now) => now?.sessionId === sessionId ? { ...now, base: null, landed: null } : now);
    } finally {
      if (toneRequest.current === token) toneRequest.current = null;
      // However it ended, this dictation's row is no longer rewriting.
      setTone((now) => now?.sessionId === sessionId && now.busy ? { ...now, busy: false } : now);
    }
  };
  // Translating works like a tone: the words go where they went, saved as the
  // transcript without teaching the dictionary. Each language starts from the
  // words before any translation, so going back and forth never compounds, and
  // "Original" puts them back without asking the server.
  const translateText = async (text: string, target: Language): Promise<string> => {
    if (!tauri()) return `(${languageName(target)}) ${text}`;
    const chunks = translationChunks(text);
    const translated: string[] = [];
    for (const chunk of chunks) translated.push((await requestTranslation({ text: chunk, source: 'auto', target })).translation);
    return joinTranslatedChunks(chunks, translated);
  };
  const translate = async (next: Language | null) => {
    const sessionId = state.sessionId;
    closeFinder();
    if (!sessionId || translateRequest.current !== null || toneRequest.current !== null) return;
    const from = ownTranslation?.language ?? null;
    const base = ownTranslation?.base ?? words;
    if (next === from && (next === null || ownTranslation?.base !== null)) return;
    if (next === null && ownTranslation?.base == null) return;
    if (next) {
      const recent = rememberLanguage(recentLanguages, next);
      setRecentLanguages(recent);
      saveRecentLanguages(recent);
    }
    setActionError(null);
    const token = ++toneSeq.current;
    translateRequest.current = token;
    const wanted = () => translateRequest.current === token && currentSession.current === sessionId;
    translationBefore.current = ownTranslation;
    setTranslation({ sessionId, base, language: next, busy: true, landed: null });
    try {
      const released = releaseEditor(sessionId);
      const text = next === null ? base : await translateText(base, next);
      await within(released, 500);
      if (!wanted()) return;
      const landed = tauri() ? (await invoke('replace_dictation', { sessionId, text })) === 'replaced' ? 'replaced' : 'copied' : 'replaced';
      const edit: Edit = { sessionId, text, learn: false };
      latestEdit.current = edit; pendingEdit.current = edit;
      void flushEdit();
      if (!wanted()) return;
      setDraft({ sessionId, source: null, text });
      setCopied(false);
      // A tone picked next rewrites the words as they are now, in this language.
      setTone((now) => now?.sessionId === sessionId && !now.busy ? { ...now, base: null, landed: null } : now);
      setTranslation({ sessionId, base, language: next, busy: false, landed });
    } catch (error) {
      if (!wanted()) return;
      setTranslation(translationBefore.current);
      setActionError(hudError(error, 'Couldn’t translate it. Try again?'));
    } finally {
      if (translateRequest.current === token) translateRequest.current = null;
    }
  };
  const openFinder = () => {
    setChoosing(false);
    if (!state.sessionId || rewriting) return;
    setLanguageQuery('');
    setLanguageActive(0);
    setFinding(true);
    // The search box needs the keyboard, as the editor does.
    if (tauri()) void invoke('focus_preview_editor', { sessionId: state.sessionId }).catch(() => {});
  };
  const closeFinder = () => {
    if (!finding) return;
    setFinding(false);
    void releaseEditor(state.sessionId);
  };
  // "Original" leads while there is one to go back to.
  const canRestore = !!ownTranslation?.language && ownTranslation.base !== null;
  const languageMatches = findLanguages(languageQuery, recentLanguages);
  const languageChoices: (Language | null)[] = [...(canRestore && !languageQuery.trim() ? [null] : []), ...languageMatches];
  const activeChoice = Math.min(languageActive, Math.max(0, languageChoices.length - 1));
  const translateButton = (
    <button type="button" className="ctl-tone ctl-translate" aria-pressed={finding} aria-haspopup="listbox" disabled={rewriting}
      title="Translate these words. They replace the pasted ones." onClick={() => finding ? closeFinder() : openFinder()}>
      <Languages className="h-3.5 w-3.5" aria-hidden />{ownTranslation?.language ? languageName(ownTranslation.language) : 'Translate'}
    </button>
  );
  const languageFinder = (
    <div className="ctl-finder">
      <input
        {...AS_TYPED}
        autoFocus
        className="ctl-find"
        type="search"
        aria-label="Search languages"
        placeholder="Search languages"
        value={languageQuery}
        role="combobox"
        aria-expanded
        aria-controls="ctl-langs"
        aria-activedescendant={languageChoices.length ? `ctl-lang-${activeChoice}` : undefined}
        onChange={(event) => { setLanguageQuery(event.target.value); setLanguageActive(0); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') { event.preventDefault(); closeFinder(); }
          else if (event.key === 'Enter') { event.preventDefault(); if (languageChoices.length) void translate(languageChoices[activeChoice]); }
          else if (event.key === 'ArrowDown' || event.key === 'ArrowRight' && event.currentTarget.selectionStart === languageQuery.length) { event.preventDefault(); setLanguageActive(Math.min(activeChoice + 1, languageChoices.length - 1)); }
          else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft' && event.currentTarget.selectionStart === 0) { event.preventDefault(); setLanguageActive(Math.max(activeChoice - 1, 0)); }
        }}
      />
      <div id="ctl-langs" role="listbox" aria-label="Languages" className="ctl-langs">
        {languageChoices.length === 0 && <span className="ctl-say ctl-quiet">No language called “{languageQuery.trim()}”</span>}
        {languageChoices.map((code, index) => (
          <button key={code ?? 'original'} id={`ctl-lang-${index}`} type="button" role="option" tabIndex={-1}
            aria-selected={(ownTranslation?.language ?? null) === code}
            data-active={index === activeChoice || undefined}
            data-recent={(code !== null && recentLanguages.includes(code) && !languageQuery.trim()) || undefined}
            className="ctl-lang"
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => setLanguageActive(index)}
            onClick={() => void translate(code)}>
            {code === null ? 'Original' : languageName(code)}
          </button>
        ))}
      </div>
    </div>
  );
  // Tone and "AI prompt" are one choice: the setting for every dictation.
  // The chip names it; the menu it opens is drawn here, in the control's own
  // look, where the words are (a native pop-up looked like another app's).
  const writeChip = (shown: Writing, disabled: boolean, toggle: () => void) => (
    <button type="button" className="ctl-write-chip" aria-haspopup="true" aria-expanded={choosing} disabled={disabled}
      title="How dictations are written. Used for every dictation." onClick={toggle}>
      <span>{WRITING_CHOICES.find((option) => option.id === writingChoice(shown))?.label}</span><ChevronDown className="h-3 w-3" aria-hidden />
    </button>
  );
  const writeMenu = (shown: Writing, disabled: boolean, pick: (next: Writing) => void) => {
    const choice = writingChoice(shown);
    return (
      <div className="ctl-write-menu" role="radiogroup" aria-label="How dictations are written">
        {WRITING_CHOICES.map((option) => (
          <button key={option.id} type="button" role="radio" aria-checked={option.id === choice} disabled={disabled} title={option.hint} className="ctl-write"
            onClick={() => pick(writingFor(option.id, shown))}>
            <span className="ctl-write-name">{option.label}</span>
            <span className="ctl-write-hint">{option.hint}</span>
            {option.id === choice && <Check className="ctl-write-tick" aria-hidden />}
          </button>
        ))}
      </div>
    );
  };
  // A rewrite for an AI is redone from the transcript it carries, so only that counts.
  const tooLong = (splitAttached(words).transcript ?? words).length > MAX_REWRITE_CHARS;
  const toneControls = !!state.sessionId && (tooLong ? (
    <div className="ctl-tones">
      <span className="ctl-say ctl-quiet">Too long to change the tone here</span>
      <span className="ctl-fill" />
      <button type="button" className="ctl-tone" onClick={() => act('show_launcher')}>Open in Eavesy</button>
    </div>
  ) : (
    <div className="ctl-tones" role="group" aria-label="How dictations are written">
      {writeChip(picked, rewriting, () => { closeFinder(); setChoosing((open) => !open); })}
      <span className="ctl-fill" />
      {translateButton}
    </div>
  ));
  const toneStamp = ownTranslation?.busy ? <span className="ctl-say ctl-quiet">Translating<span className="ctl-dots" aria-hidden><i /><i /><i /></span></span>
    : ownTranslation?.landed === 'replaced' ? <Stamp tone="leaf">{ownTranslation.language ? languageName(ownTranslation.language) : 'Original'}</Stamp>
    : ownTranslation?.landed === 'copied' ? <><Stamp tone="manila">Copied</Stamp><span className="ctl-say ctl-quiet">{PASTE_KEYS} to paste</span></>
    : ownTone?.busy ? <span className="ctl-say ctl-quiet">Rewriting<span className="ctl-dots" aria-hidden><i /><i /><i /></span></span>
    : ownTone?.landed === 'replaced' ? <Stamp tone="leaf">Updated</Stamp>
    : ownTone?.landed === 'copied' ? <><Stamp tone="manila">Copied</Stamp><span className="ctl-say ctl-quiet">{PASTE_KEYS} to paste</span></>
    : null;

  const anyDragActive = dragActive || htmlDragActive;
  const saveDroppedOrPastedFiles = async (files: File[]): Promise<number> => {
    const images = files.filter((file) => file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/i.test(file.name));
    if (!images.length) return 0;
    if (!tauri()) {
      flashBarStamp(images.length === 1 ? 'Saved image' : `Saved ${images.length} images`);
      return images.length;
    }
    const core = tauri()?.core;
    if (!core) {
      setActionError('Couldn’t reach Eavesy to save that image.');
      return 0;
    }
    let savedCount = 0;
    for (const img of images) {
      const label = img.name ? `${img.name}: ` : '';
      try {
        const buf = await img.arrayBuffer();
        if (buf.byteLength > 25 * 1024 * 1024) {
          setActionError(`${label}That image is too large to keep (over 25 MB).`);
          continue;
        }
        await core.invoke('save_image_bytes', new Uint8Array(buf), {
          headers: {
            'x-image-name': encodeURIComponent(img.name || ''),
            'x-image-mime': img.type || '',
          },
        });
        savedCount += 1;
      } catch (error) {
        setActionError(`${label}${hudError(error, 'Couldn’t save that image.')}`);
      }
    }
    if (savedCount > 0) {
      flashBarStamp(savedCount === 1 ? 'Saved image' : `Saved ${savedCount} images`);
    }
    return savedCount;
  };
  const closeCaptureMenu = () => {
    if (!captureMenu) return;
    setCaptureMenu(false);
    if (tauri()) void invoke('hud_capture_menu', { open: false }).catch(() => {});
  };
  // Talk to Eavesy, next to dictation on every shape of the bar: the mic types what you say, this does it.
  const doIt = (className: string, iconOnly = false) => (
    <button type="button" disabled={busy} className={className} aria-label="Do it: tell Eavesy what you want done"
      title={`Say what you want done and Eavesy does it${talkShortcut ? ` (${talkShortcut})` : ''}`}
      onClick={() => { closeCaptureMenu(); void act('assistant_talk'); }}>
      <Sparkles className="h-3.5 w-3.5" />{!iconOnly && 'Do it'}
    </button>
  );
  // The command bar's fixed places: the same buttons in the same spots whether
  // it is resting, recording or showing a result, so your screenshots and
  // everything you copied are one click away without stopping anything.
  const libraryTitle = `Open your library: notes, recordings and screenshots${toggleShortcut ? ` (${toggleShortcut})` : ''}`;
  // Named at rest, where it is looked for; its icon alone while a capture needs the room.
  const home = (
    <button type="button" onClick={() => { closeCaptureMenu(); void act('show_launcher'); }} aria-label="Open Library" title={libraryTitle} className="ctl-btn ctl-icon ctl-home" data-named={state.phase === 'idle' || undefined}>
      <House className="h-3.5 w-3.5" />{state.phase === 'idle' && <span>Library</span>}
    </button>
  );
  const places = (
    <>
      <button type="button" onClick={() => { closeCaptureMenu(); void act('show_clipboard', { view: 'screenshots' }); }} aria-label="Screenshots" title={`Screenshots${shotsShortcut ? ` (${shotsShortcut})` : ''}`} className="ctl-btn ctl-icon">
        <Images className="h-3.5 w-3.5" />
      </button>
      <button type="button" onClick={() => { closeCaptureMenu(); void act('show_clipboard', { view: 'clipboard' }); }} aria-label="Clipboard history" title={`Clipboard history${clipShortcut ? ` (${clipShortcut})` : ''}`} className="ctl-btn ctl-icon">
        <ClipboardList className="h-3.5 w-3.5" />
      </button>
      <button type="button" onClick={() => { closeCaptureMenu(); void act('show_clipboard', { view: 'downloads' }); }} aria-label="Downloads" title={`Downloads${downloadsShortcut ? ` (${downloadsShortcut})` : ''}`} className="ctl-btn ctl-icon">
        <FolderDown className="h-3.5 w-3.5" />
      </button>
    </>
  );
  // The last slot puts away what is showing: a recording's control, then its result.
  const putAway = state.phase === 'recording'
    ? (
      <button type="button" disabled={opening || !state.sessionId} onClick={() => { if (tauri()) void invoke('tuck_hud').catch((error: unknown) => setActionError(hudError(error, 'Couldn’t hide Eavesy. Try again?'))); }}
        aria-label="Hide Eavesy while it records" title={`Hide this while it records. The recording carries on${hideShortcut ? `; ${hideShortcut} brings it back` : '; Eavesy in the menu bar brings it back'}.`} className="ctl-btn ctl-icon"><EyeOff className="h-3.5 w-3.5" /></button>
    )
    : state.phase === 'transcribing' || state.phase === 'prompt' || (receipt && receipt !== 'blocked')
      ? <span className="ctl-slot" aria-hidden />
      : collapseButton;
  let top: ReactNode;
  let below: ReactNode = null;
  let foot: ReactNode = null;
  // A failed action says so where the phase says how it's going (the voice
  // bars, "Writing it down", the stamp), and every control stays.
  const errorSay = actionError ? <span role="alert" title={actionError} className="ctl-say ctl-warn">{actionError}</span> : null;

  if (state.phase === 'recording') {
    // A dictation (not a screen recording, not talking to Eavesy): how it is
    // written and whether it is typed live are always in reach.
    const dictating = !video && !eavesy && !replying && state.mode === 'audio';
    const noLiveWords = !!state.sessionId && captionsOff === state.sessionId;
    // Working on what you're saying, not on something you asked before it.
    const onThis = answeringNow?.hearing && answeringNow.hearing === state.sessionId ? answeringNow : null;
    // Without live words it can't tell when you're done, so Stop still sends.
    const working = eavesy && !opening && !!onThis && !noLiveWords;
    // Both sides of a call: nothing is pasted, it is saved as a meeting.
    const meeting = state.mode === 'meeting';
    const toggleTypeLive = async () => {
      if (typeLiveBusy.current || stoppingRef.current === state.sessionId) return;
      const next = !typeLive;
      setTypeLive(next);
      if (!tauri()) return;
      typeLiveBusy.current = true;
      try {
        await invoke('set_type_as_you_talk', { enabled: next, sessionId: state.sessionId });
      } catch (error) {
        setTypeLive(!next);
        setActionError(hudError(error, 'Couldn’t change that. Try again?'));
      } finally {
        typeLiveBusy.current = false;
      }
    };
    // The options open under the controls: the window takes their size first, and gives it back after.
    const showOptions = async (open: boolean) => {
      if (!open) setChoosing(false);
      // Rust says whether the window has room for them: not when the recording ended first.
      const opened = tauri() ? await invoke('hud_options', { open }).then((ok) => ok === true, () => false) : open;
      if (!open) return;
      if (opened) setChoosing(true);
      else setActionError('Couldn’t open the options. Try again?');
    };
    // A paused screen recording: its timer stands still at the moment it was paused.
    const pausedAtMs = video && !opening ? state.pausedAtMs ?? null : null;
    const paused = pausedAtMs !== null;
    const elapsedSec = Math.max(0, Math.floor(((pausedAtMs ?? now) - (state.startedAtMs ?? now)) / 1000));
    const cancelDisabled = opening || !state.sessionId || stopping === state.sessionId;
    // The length needs only the recording; the highlight count joins it when
    // the highlighter's session is this one (it is begun with the capture's id).
    if (video && state.sessionId) {
      const before = videoFacts.current?.sessionId === state.sessionId ? videoFacts.current.highlights : 0;
      videoFacts.current = { sessionId: state.sessionId, seconds: elapsedSec, highlights: marking.sessionId === state.sessionId ? marking.marks.length : before };
    }
    const countdown = video && opening && state.startedAtMs ? Math.max(1, Math.ceil((state.startedAtMs - now) / 1000)) : null;
    if (countdown !== null) top = (
      <>
        <span className="ctl-count-in" aria-hidden>{countdown}</span>
        <span className="ctl-say" role="status" aria-label={`Recording starts in ${countdown}`}>{notice ? 'Recording the screen your pointer is on' : 'Recording your screen and mic'}</span>
        <span className="ctl-fill" />
        <button type="button" onClick={() => act('skip_screen_countdown')} title="Skip the countdown and record now" className="ctl-btn">Start now</button>
        <button type="button" onClick={() => act('cancel_screen_countdown')} aria-label="Cancel" title="Cancel: nothing is recorded" className="ctl-btn ctl-icon"><X className="h-3.5 w-3.5" /></button>
      </>
    );
    else top = (
      <>
        {opening ? (!video && errorSay) || <span className="ctl-say ctl-quiet ctl-breathe" title={video ? 'macOS may ask for screen and microphone access first' : undefined}>Starting…</span> : (
          <>
            <span className="ctl-rec" data-paused={paused || undefined} aria-hidden />
            <span className="ctl-timer">{clock(elapsedSec)}</span>
            {video ? errorSay ?? (paused ? <span className="ctl-say ctl-quiet" role="status" title="Nothing is being recorded: no screen, no microphone. The video picks up from here when you resume.">Paused</span> : <MicState heard={mic.heard} silent={mic.silent} />) : errorSay ?? <VoiceBars sessionId={live ? state.sessionId ?? null : null} />}
          </>
        )}
        {video && !opening && !errorSay && !paused && <Marking state={marking} act={act} />}
        {eavesy && (onThis
          ? <span className="ctl-say" role="status" title="Eavesy has started on what you’ve said so far. Keep talking to add to it or change it.">{onThis.line ?? 'On it'}</span>
          : <Stamp tone="manila" fit title="Talk to Eavesy: what you say is for Eavesy to do. Nothing is typed into your app.">Asking Eavesy</Stamp>)}
        {replying && !opening && <Stamp tone="agent" fit title={`Eavesy just read out a question from ${replying.name || 'a Claude Code session'}, so this Talk is your answer to it. Nothing is typed into your app.`}>Replying to Claude</Stamp>}
        {meeting && !opening && <span className="ctl-say ctl-quiet" role="status" aria-label="Recording meeting">Meeting</span>}
        <span className="ctl-fill" />
        {dictating && !opening && writeChip(prefs ?? PLAIN, cancelDisabled, () => void showOptions(!choosing))}
        {meeting && !opening && meetingOpen && (
          <button type="button" disabled={!state.sessionId || starting} onClick={() => void startRecording('image')} aria-label="Add a screenshot to this meeting" title="Add a screenshot to this meeting" className="ctl-btn ctl-icon"><Camera className="h-3.5 w-3.5" /></button>
        )}
        {meeting && !opening && meetingOpen && look.compact && (
          <button type="button" disabled={!state.sessionId} onClick={() => { if (tauri()) void invoke('tuck_hud').catch((error: unknown) => setActionError(hudError(error, 'Couldn’t hide Eavesy. Try again?'))); }}
            aria-label="Hide Eavesy while it records" title={`Hide this while you share your screen. The recording carries on${hideShortcut ? `; ${hideShortcut} brings it back` : '; Eavesy in the menu bar brings it back'}.`} className="ctl-btn ctl-icon"><EyeOff className="h-3.5 w-3.5" /></button>
        )}
        {video && !opening && (paused
          ? <button type="button" disabled={cancelDisabled} onClick={() => void act('set_screen_recording_paused', { sessionId: state.sessionId, paused: false })} title="Carry on recording from here" className="ctl-btn ctl-resume"><Play className="h-3 w-3" fill="currentColor" />Resume</button>
          : <button type="button" disabled={cancelDisabled} onClick={() => void act('set_screen_recording_paused', { sessionId: state.sessionId, paused: true })} aria-label="Pause recording" title="Pause: nothing is recorded until you resume" className="ctl-btn ctl-icon"><Pause className="h-3.5 w-3.5" fill="currentColor" /></button>)}
        {/* Eavesy is already at work on what you've said: one button for that, one for all of it. */}
        {working ? <button type="button" disabled={cancelDisabled} onClick={() => { void act('assistant_stop'); cancelRecording(state.sessionId, 0); }} aria-label="End" title="End: stops listening, and stops what Eavesy is doing" className="ctl-btn">End</button>
          : discarding === state.sessionId
          ? <button type="button" disabled={cancelDisabled} onClick={() => cancelRecording(state.sessionId, elapsedSec)} aria-label="Discard this recording" title="Click again to throw this recording away" className="ctl-btn ctl-discard">Discard</button>
          : <button type="button" disabled={cancelDisabled} onClick={() => cancelRecording(state.sessionId, elapsedSec)} aria-label="Cancel recording" title="Cancel: throw this recording away without saving" className="ctl-btn ctl-icon"><X className="h-3.5 w-3.5" /></button>}
        {meeting && !opening && (
          <button type="button" aria-expanded={meetingOpen} onClick={toggleMeeting} aria-label={meetingOpen ? 'Hide the transcript' : 'Show the transcript'} title={meetingOpen ? 'Hide the transcript. The recording carries on.' : 'Read along: transcript, overview and Ask'} className="ctl-btn ctl-icon">
            <ChevronDown className="h-3.5 w-3.5" style={meetingOpen ? { transform: 'rotate(180deg)' } : undefined} />
          </button>
        )}
        {working ? <button type="button" onClick={() => act('assistant_stop')} aria-label="Stop Eavesy" title="Stop what Eavesy is doing. It keeps listening, so you can say what you want instead. What it already did stays done." className="ctl-btn ctl-stop"><Square className="h-2.5 w-2.5" fill="currentColor" />Stop</button>
          : <button type="button" disabled={opening || !state.sessionId || stopping === state.sessionId} onClick={() => stopRecording(state.sessionId)} aria-label={`Stop${kbd}`} title={`Stop${video ? ' and save recording' : meeting ? ' and save the meeting' : eavesy ? ' and send to Eavesy' : replying ? ' and send your reply' : ' and paste'}${kbd}`} className="ctl-btn ctl-stop"><Square className="h-2.5 w-2.5" fill="currentColor" />Stop</button>}
      </>
    );
    const doneHint = eavesy ? (noLiveWords ? (talkShortcut ? `tap ${talkShortcut} to send` : 'press Stop to send') : 'it starts as you talk')
      : replying ? (shortcut ? `tap ${shortcut} to send your reply` : 'press Stop to send your reply')
      : shortcut ? `tap ${shortcut} to paste` : 'press Stop to paste';
    if (meeting && !meetingOpen) below = null;
    else if (meeting) below = <MeetingPanel sessionId={state.sessionId ?? null} rows={lines.length ? lines : PREVIEW_MEETING} startedAtMs={state.startedAtMs ?? null} releaseKeys={() => void releaseEditor(state.sessionId)} empty={actionError ?? (opening ? 'Opening the mic…' : noLiveWords ? 'Live words are off on this Mac. The meeting is still recording, and its transcript is written when you press Stop.' : 'Recording both sides of the call. What is said shows up here.')} />;
    else if (dictating && choosing && !opening && !rowOnly) below = (
      <div className="ctl-options">
        {writeMenu(prefs ?? PLAIN, cancelDisabled, (next) => { void pickWhileRecording(next); void showOptions(false); })}
        {/* Always there, so the menu keeps its size: it does something only for an AI prompt. */}
        <button type="button" role="switch" aria-checked={attach} disabled={cancelDisabled || writingChoice(prefs ?? PLAIN) !== 'ai'} className="ctl-switch-row ctl-option-switch"
          title={writingChoice(prefs ?? PLAIN) === 'ai' ? ATTACH_TRANSCRIPT_HINT : `For AI prompts. ${ATTACH_TRANSCRIPT_HINT}`} onClick={() => void toggleAttach()}>
          <span>Attach transcript</span><span className="ctl-switch" aria-hidden />
        </button>
        <button type="button" role="switch" aria-checked={typeLive} disabled={cancelDisabled} className="ctl-switch-row ctl-option-switch"
          title={typeLive ? 'Your words are typed where your cursor is while you talk. Turn off to paste them when you stop.' : 'Your words are pasted when you stop. Turn on to type them where your cursor is while you talk.'}
          onClick={() => void toggleTypeLive()}>
          <span>Type as I talk</span><span className="ctl-switch" aria-hidden />
        </button>
      </div>
    );
    else if (!video && look.lines) below = transcriptEditor(opening ? 'Opening the mic…' : noLiveWords ? `Live words are off on this Mac. Talk, then ${doneHint}` : elapsedSec >= 2 ? `Recording. Waiting for live words… ${doneHint}` : `${eavesy ? 'Say what to do' : replying ? `Answering ${replying.name || 'Claude'}` : 'Listening'}… ${doneHint}`);
  } else if (state.phase === 'transcribing') {
    top = <>{errorSay ?? <span className="ctl-say">{video ? 'Saving' : state.mode === 'meeting' ? 'Saving the meeting' : eavesy ? answeringNow?.line ?? 'Eavesy’s thinking' : 'Writing it down'}<span className="ctl-dots" aria-hidden><i /><i /><i /></span></span>}<span className="ctl-fill" />
      {eavesy && answeringNow && <button type="button" onClick={() => act('assistant_stop')} aria-label="Stop Eavesy" title="Stop: Eavesy gives your apps back. What it already did stays done." className="ctl-btn ctl-stop"><Square className="h-2.5 w-2.5" fill="currentColor" />Stop</button>}</>;
    if (!video && look.lines) below = transcriptEditor(eavesy ? (answeringNow ? 'Working on it…' : 'Sending what you said…') : 'Turning your words into text…');
  } else if (state.phase === 'done' && eavesy) {
    // Eavesy's answer: in full here, a sentence or two out loud (assistant.md B4).
    top = (
      <>
        {errorSay ?? <Stamp tone="manila">Eavesy</Stamp>}
        <span className="ctl-fill" />
        <button type="button" className="ctl-btn" onClick={() => act('hud_assistant', { action: 'repeat' })} title="Say it again"><Volume2 className="h-3.5 w-3.5" />Repeat</button>
        <button type="button" className="ctl-btn" onClick={() => act('hud_assistant', { action: 'open' })} title="Open the conversation"><Maximize2 className="h-3.5 w-3.5" />Open</button>
        {minimize}
      </>
    );
    below = <>
      <p className="ctl-words ctl-answer" aria-live="polite">{state.message}</p>
      {talkShortcut && <p className="ctl-reply-hint">Press {talkShortcut} to reply.</p>}
    </>;
  } else if (state.phase === 'done' && video) {
    // Saved at once; the narration and screen text Copy carries take a little longer.
    const facts = videoFacts.current?.sessionId === state.sessionId ? videoFacts.current : null;
    const length = facts ? clock(facts.seconds) : null;
    const highlights = facts && facts.highlights > 0 ? `${facts.highlights} ${facts.highlights === 1 ? 'highlight' : 'highlights'}` : null;
    const ready = !!notice;
    const partly = !!notice?.startsWith('Partly');
    const dots = <span className="ctl-dots" aria-hidden><i /><i /><i /></span>;
    top = <>{errorSay
      ?? (copied ? <><Stamp tone="manila">Copied</Stamp><span className="ctl-say ctl-quiet">{PASTE_KEYS} to paste</span></>
      : copying ? <span className="ctl-say ctl-quiet" role="status">{ready ? 'Copying' : 'Copies when it’s ready'}{dots}</span>
      : partly ? <><Stamp tone="warn" title={notice ?? undefined}>Partly ready</Stamp>{length && <span className="ctl-say ctl-quiet">{length}</span>}</>
      : ready ? <><Stamp tone="leaf" title={notice ?? undefined}>Ready</Stamp><span className="ctl-say ctl-quiet">{[length, highlights].filter(Boolean).join(' · ')}</span></>
      : <span className="ctl-say ctl-quiet" role="status" title="The video is saved. Eavesy is reading the narration and the screen so Copy carries both.">Saved{length ? ` ${length}` : ''} · preparing{dots}</span>)}
      <span className="ctl-fill" />
      <button type="button" className="ctl-btn ctl-icon" onClick={openCapture} aria-label="Open recording" title="Open the recording"><Maximize2 className="h-3.5 w-3.5" /></button>
      <button type="button" className="ctl-btn" disabled={copying} title={ready ? 'Copy the walkthrough: narration, screen text and highlights' : 'Copies as soon as the walkthrough is ready'} onClick={() => copy('copy_capture_media', { id: state.sessionId })}><Copy className="h-3.5 w-3.5" />Copy</button>{minimize}{close}</>;
  } else if (state.phase === 'done' && state.mode === 'image') {
    top = (
      <>
        {errorSay ?? <Stamp tone="manila">{copied ? 'Copied' : 'Snapped'}</Stamp>}
        <span className="ctl-fill" />
        <button type="button" className="ctl-btn" onClick={openCapture}><Maximize2 className="h-3.5 w-3.5" />Open</button>
        <button type="button" className="ctl-btn" onClick={() => copy('copy_capture_media', { id: state.sessionId })}><Copy className="h-3.5 w-3.5" />Copy</button>
        {minimize}
        {close}
      </>
    );
    below = (
      <button type="button" className="ctl-shot" onClick={openCapture} aria-label="Open the screenshot" title="Open the screenshot">
        {imageSrc ? <img src={imageSrc} alt="" draggable={false} /> : <span className="ctl-shot-wait" />}
      </button>
    );
  } else if (receipt) {
    // The words are already where they went: say so on the pill, and keep them one hover away.
    const stamp = receipt === 'blocked' ? <Stamp tone="warn">Not pasted</Stamp>
      : receipt === 'copied' ? <><Stamp tone="manila">Copied</Stamp><span className="ctl-say ctl-quiet">{PASTE_KEYS} to paste</span></>
      : receipt === 'kept' ? <><Stamp tone="manila">As typed</Stamp><span className="ctl-say ctl-quiet" title={notice ?? undefined}>Tidied on clipboard</span></>
      : <Stamp tone="leaf" title={state.destination ? `Sent to ${state.destination} · ${wordCount(words)}` : undefined}>{state.destination ? 'Sent to' : 'Pasted'}<span className="ctl-stamp-sub">{state.destination ? ' ' + (state.destination.length > 14 ? state.destination.slice(0, 13) + '…' : state.destination) : ' · ' + wordCount(words)}</span></Stamp>;
    top = (
      <>
        {errorSay ?? learnedStamp ?? stamp}
        <span className="ctl-fill" />
        {receipt === 'pasted' && <button type="button" className="ctl-btn" onClick={() => { if (state.sessionId) void showDrawer(state.sessionId); }}>Review</button>}
        {receipt === 'blocked' && <button type="button" className="ctl-btn" onClick={() => act('open_privacy_settings', { pane: 'accessibility' })}><ShieldCheck className="h-3.5 w-3.5" />Allow</button>}
        {receipt === 'blocked' && minimize}
      </>
    );
  } else if (state.phase === 'done' && (size === 'wide' || size === 'result')) {
    const stamp = learnedStamp ?? (notPasted ? <Stamp tone="warn">Not pasted</Stamp> : draftKept ? <Stamp tone="manila">As typed</Stamp> : notice ? <Stamp tone="manila">Copied</Stamp> : <Stamp tone="leaf" title={state.destination ? `Sent to ${state.destination} · ${wordCount(words)}` : undefined}>{state.destination ? 'Sent to' : 'Pasted'}<span className="ctl-stamp-sub">{state.destination ? ' ' + (state.destination.length > 14 ? state.destination.slice(0, 13) + '…' : state.destination) : ' · ' + wordCount(words)}</span></Stamp>);
    // A rewrite's own stamp outranks the save it starts, so "Updated" doesn't flicker through "Saving…".
    const status = saveError ? <span role="alert"><span className="ctl-say ctl-warn">Save failed </span><button ref={retrySaveButton} className="ctl-btn ctl-warn" title={saveError} onClick={() => void flushEdit()}>Retry save</button></span>
      : errorSay ?? toneStamp ?? (saving ? <span className="ctl-say ctl-quiet">Saving…</span> : stamp);
    top = (
      <>
        {status}
        {notice && !notPasted && !learnedStamp && !toneStamp && !errorSay && <span className="ctl-say ctl-quiet">{draftKept ? 'Tidied on clipboard' : `${PASTE_KEYS} to paste`}</span>}
        {!notice && !toneStamp && !errorSay && hasAttachedTranscript(words) && <span className="ctl-say ctl-quiet" title="Rewritten as a prompt for an AI agent, with the full transcript attached below it">Rewritten · transcript attached</span>}
        <span className="ctl-fill" />
        {notPasted && <button type="button" className="ctl-btn" onClick={() => act('open_privacy_settings', { pane: 'accessibility' })}><ShieldCheck className="h-3.5 w-3.5" />Allow</button>}
        {size === 'result' && <button type="button" className="ctl-btn ctl-icon" onClick={openCapture} aria-label="Open in Eavesy" title="Open in Eavesy, with the whole transcript"><Maximize2 className="h-3.5 w-3.5" /></button>}
        {words && copyWords}
        {minimize}
        {close}
      </>
    );
    below = editable ? finding && size === 'result' ? languageFinder : choosing && size === 'result' ? writeMenu(picked, rewriting, (next) => { setChoosing(false); void change(next); }) : transcriptEditor() : <p className="ctl-line ctl-quiet" title={notice ?? undefined}>{notice}</p>;
    if (size === 'result' && editable) foot = toneControls;
  } else if (state.phase === 'saved' && notice) {
    // Saved, but not typed where the cursor was: say so, and why, never a plain "Saved".
    top = <>{errorSay ?? learnedStamp ?? <Stamp tone="warn" title={notice}>Not typed</Stamp>}<span className="ctl-fill" />{history}{minimize}{close}</>;
    below = <p className="ctl-line" title={notice}>{notice}</p>;
  } else if (learnedStamp && !errorSay && ['idle', 'saved', 'done'].includes(state.phase)) {
    // Briefly, the whole pill is the confirmation: a word fits where Close was.
    top = <>{learnedStamp}<span className="ctl-fill" /></>;
  } else if (state.phase === 'done' || state.phase === 'saved') {
    top = <>{errorSay ?? <Stamp tone="manila">Saved</Stamp>}<span className="ctl-fill" />{history}{minimize}{close}</>;
  } else if (state.phase === 'prompt') {
    // A call started (Rust's `meeting_watch`). With a deadline it records when
    // the countdown ends unless told not to; without one it only asks. Not red:
    // nothing is listening until it records.
    const left = state.startedAtMs ? Math.max(0, Math.ceil((state.startedAtMs - now) / 1000)) : null;
    const answer = (record: boolean) => { if (state.sessionId) void act('answer_meeting_prompt', { sessionId: state.sessionId, record }); };
    top = (
      <>
        <span className="ctl-say" role="status">{left === null ? 'Record this call?' : left === 0 ? 'Starting…' : `Recording in ${left}s`}</span>
        <span className="ctl-fill" />
        {/* At zero the app is already starting the recording: there is nothing left to answer. */}
        {left !== 0 && (
          <>
            <button type="button" className="ctl-btn" onClick={() => answer(false)}>Don’t record</button>
            <button type="button" className="ctl-btn ctl-primary" onClick={() => answer(true)}>{left === null ? 'Record' : 'Record now'}</button>
          </>
        )}
      </>
    );
    const about = `${state.message ?? 'A call'} started. Let people know you’re recording.`;
    below = <p className="ctl-line ctl-quiet" title={about}>{about}</p>;
  } else if (state.phase === 'failed') {
    // A raw error isn't proof nothing was saved (the words may already be pasted): stay neutral.
    const why = state.message ? hudError(state.message, 'Something went wrong. Try again?') : 'Nothing was saved. Try again?';
    if (size === 'pill') {
      // Short enough to read where it happened: one line on the pill, then it rests.
      const line = actionError ?? why;
      top = <><span className="ctl-say ctl-warn" role={actionError ? 'alert' : 'status'} title={line}>{line}</span><span className="ctl-fill" />{close}</>;
    } else {
      top = <><span className="ctl-say ctl-warn">Didn’t catch that</span><span className="ctl-fill" />{history}{minimize}{close}</>;
      below = errorSay ? <p role="alert" className="ctl-line ctl-warn" title={actionError ?? undefined}>{actionError}</p> : <p className="ctl-line ctl-quiet" title={why}>{why}</p>;
    }
  } else if (errorSay) {
    // Idle has no status slot: the error stands in for the capture buttons until it clears.
    top = <>{errorSay}<span className="ctl-fill" />{close}</>;
  } else if (anyDragActive) {
    top = (
      <div className="ctl-drop-banner" aria-live="polite">
        <ImagePlus className="h-4 w-4 shrink-0" aria-hidden />
        <span className="ctl-drop-label">Drop images or files to save to Eavesy</span>
      </div>
    );
  } else if (look.compact) {
    // Classic compact 300×36 pill (Settings → Pill → Compact pill).
    top = (
      <>
        <button type="button" onClick={() => act('show_launcher')} aria-label="Open Library" title={libraryTitle} className="ctl-btn ctl-icon ctl-home"><House className="h-3.5 w-3.5" /></button>
        <button type="button" disabled={busy} onClick={() => void startRecording()} aria-label={`Talk${kbd}`} title={`Talk, then paste where your cursor is${kbd}`} className="ctl-btn ctl-talk">
          <AudioLines className="h-3.5 w-3.5" />Talk{shortcut && <kbd className="ctl-kbd">{shortcut}</kbd>}
        </button>
        {doIt('ctl-btn ctl-icon ctl-do', true)}
        <button type="button" disabled={busy} onClick={() => void startRecording('meeting')} aria-label="Record a meeting" title="Record a meeting: both sides of the call" className="ctl-btn ctl-icon"><Users className="h-3.5 w-3.5" /></button>
        <button type="button" disabled={busy} onClick={() => void startRecording('image')} aria-label="Take screenshot" title="Take screenshot" className="ctl-btn ctl-icon"><Camera className="h-3.5 w-3.5" /></button>
        <button type="button" disabled={busy} onClick={() => void startRecording('video')} aria-label="Record screen video" title="Record your screen and mic" className="ctl-btn ctl-icon"><Clapperboard className="h-3.5 w-3.5" /></button>
        <button type="button" onClick={() => act('show_clipboard', { view: 'clipboard' })} aria-label="Clipboard and screenshot history" title={`Clipboard and screenshot history${clipShortcut ? ` (${clipShortcut})` : ''}`} className="ctl-btn ctl-icon"><ClipboardList className="h-3.5 w-3.5" /></button>
        <span className="ctl-fill" />
        {close}
      </>
    );
  } else {
    // Expanded Omni-Bar: Home, + Capture/Attach menu, Unified Search/Ask/Note/Mic/Image-Drop pill, Sessions, Screenshots, Clipboard, Close.
    const toggleCaptureMenu = () => {
      const next = !captureMenu;
      if (!tauri()) {
        setCaptureMenu(next);
        return;
      }
      void invoke('hud_capture_menu', { open: next })
        .then((opened) => setCaptureMenu(opened === true))
        .catch(() => setCaptureMenu(false));
    };
    const runCapture = (kind?: 'meeting' | 'image' | 'video' | 'assistant') => {
      closeCaptureMenu();
      if (kind === 'assistant') {
        void act('assistant_talk');
      } else {
        void startRecording(kind);
      }
    };
    const pickFilesFromHud = async () => {
      closeCaptureMenu();
      const dialog = tauri()?.dialog;
      if (!dialog) {
        omniFileRef.current?.click();
        return;
      }
      try {
        const picked = await dialog.open({ directory: false, multiple: true, title: 'Add images or files to Eavesy' });
        const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
        if (!paths.length) return;
        const res = (await invoke('import_files', { paths })) as { ids?: string[]; skipped?: string[] } | null;
        if (res?.ids?.length) {
          const allImg = paths.every((p) => /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/i.test(p));
          flashBarStamp(allImg
            ? (res.ids.length === 1 ? 'Saved image' : `Saved ${res.ids.length} images`)
            : (res.ids.length === 1 ? 'Saved file' : `Saved ${res.ids.length} files`));
        } else if (res?.skipped?.length) {
          setActionError(res.skipped[0]);
        }
      } catch (error) {
        setActionError(hudError(error, 'Couldn’t add those files'));
      }
    };
    // The bar's box opens the one search window (Spotlight): search, capture, ask or note.
    const openSearch = () => {
      closeCaptureMenu();
      if (!tauri()) { flashBarStamp('Opened search'); return; }
      void invoke('spotlight_show', { query: null, mode: null }).catch((error: unknown) => setActionError(hudError(error, 'Couldn’t open search')));
    };

    top = (
      <>
        {home}

        <button
          type="button"
          disabled={busy}
          aria-haspopup="menu"
          aria-expanded={captureMenu}
          aria-label="Capture or attach"
          onClick={toggleCaptureMenu}
          title={`Capture or attach (Talk ${shortcut || 'fn'}, Meeting, Screenshot, Video, Image)`}
          className="ctl-btn ctl-icon ctl-capture-btn"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>

        <input
          ref={omniFileRef}
          type="file"
          accept="image/*,audio/*,video/*,.txt,.md,.markdown"
          multiple
          hidden
          tabIndex={-1}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            if (files.length) void saveDroppedOrPastedFiles(files);
          }}
        />

        <div className="ctl-omni">
          {barStamp ? (
            <div className="ctl-omni-stamp">
              <Stamp tone="leaf">{barStamp}</Stamp>
              <button
                type="button"
                className="ctl-omni-open"
                onClick={() => { setBarStamp(null); void act('show_launcher'); }}
              >
                Open
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                className="ctl-omni-input ctl-omni-trigger"
                aria-label="Search"
                title="Search apps, files and captures"
                onClick={openSearch}
              >
                <Search className="ctl-omni-icon h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>Search</span>
              </button>
                <button
                  type="button"
                  disabled={busy}
                  aria-label="Talk to dictate"
                  title={`Dictate: types what you say (${shortcut || 'fn'})`}
                  className="ctl-omni-mic"
                  onClick={() => { closeCaptureMenu(); void startRecording(); }}
                >
                  <Mic className="h-3.5 w-3.5" />
                </button>
            </>
          )}
        </div>

        {doIt('ctl-btn ctl-do')}

        <button type="button" className="ctl-btn" title={noteShortcut ? `Quick note (${noteShortcut})` : 'Quick note'}
          onClick={quickNote}>
          <PencilLine className="h-3.5 w-3.5" />Note
        </button>

        {places}

        {close}
      </>
    );

    if (captureMenu) {
      below = (
        <div className="ctl-cap-menu" role="menu" aria-label="Capture or attach">
          <button type="button" role="menuitem" className="ctl-cap-item" onClick={() => void pickFilesFromHud()}>
            <ImagePlus className="h-3.5 w-3.5" />
            <span className="ctl-cap-name">Add image or file…</span>
            <span className="ctl-cap-hint">Or drop anywhere on bar</span>
          </button>
          <button type="button" role="menuitem" className="ctl-cap-item" onClick={() => runCapture()}>
            <AudioLines className="h-3.5 w-3.5" />
            <span className="ctl-cap-name">Talk</span>
            <span className="ctl-cap-hint">Dictate &amp; paste at cursor</span>
            {shortcut && <kbd className="ctl-kbd">{shortcut}</kbd>}
          </button>
          <button type="button" role="menuitem" className="ctl-cap-item" onClick={() => runCapture('meeting')}>
            <Users className="h-3.5 w-3.5" />
            <span className="ctl-cap-name">Meeting</span>
            <span className="ctl-cap-hint">Both sides of a call</span>
          </button>
          <button type="button" role="menuitem" className="ctl-cap-item" onClick={() => runCapture('image')}>
            <Camera className="h-3.5 w-3.5" />
            <span className="ctl-cap-name">Screenshot</span>
            <span className="ctl-cap-hint">Pick an area to save</span>
          </button>
          <button type="button" role="menuitem" className="ctl-cap-item" onClick={() => runCapture('video')}>
            <Clapperboard className="h-3.5 w-3.5" />
            <span className="ctl-cap-name">Screen video</span>
            <span className="ctl-cap-hint">Screen + mic walkthrough</span>
            {screenShortcut && <kbd className="ctl-kbd">{screenShortcut}</kbd>}
          </button>
          <button type="button" role="menuitem" className="ctl-cap-item" onClick={() => runCapture('assistant')}>
            <Sparkles className="h-3.5 w-3.5" />
            <span className="ctl-cap-name">Do it</span>
            <span className="ctl-cap-hint">Say it, Eavesy does it</span>
            {talkShortcut && <kbd className="ctl-kbd">{talkShortcut}</kbd>}
          </button>
        </div>
      );
    }
  }

  // The grip in the corner of a meeting's box: drag it to make the box any
  // size. Rust keeps the top left where it is and remembers the size.
  const pressGrip = (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const from = { x: e.screenX, y: e.screenY, width: window.innerWidth, height: window.innerHeight };
    // One resize at a time, always to the newest size asked for.
    let next: { width: number; height: number } | null = null;
    let sending = false;
    const send = () => {
      if (sending || !next || !tauri()) return;
      const size = next;
      next = null;
      sending = true;
      void invoke('resize_meeting_control', size).catch(() => {}).finally(() => { sending = false; send(); });
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('blur', up);
    };
    function move(ev: globalThis.MouseEvent) {
      // Let go where the window never heard of it: the drag is over.
      if (!(ev.buttons & 1)) { up(); return; }
      next = { width: from.width + ev.screenX - from.x, height: from.height + ev.screenY - from.y };
      send();
    }
    window.addEventListener('blur', up);
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  if (saveError && ['recording', 'transcribing'].includes(state.phase)) {
    top = <>{top}<button type="button" className="ctl-btn ctl-warn" title={saveError} onClick={sendLiveEdit}>Retry save</button></>;
  }

  return (
    <div
      aria-label={live ? 'Eavesy recording' : 'Eavesy'}
      data-phase={opening ? 'starting' : state.phase}
      data-size={size}
      data-mode={eavesy ? 'eavesy' : replying ? 'reply' : undefined}
      data-swap={swap % 2 ? 'a' : 'b'}
      data-marking={video && live && marking.tool ? 'true' : undefined}
      data-translucent={(look.opacity < 100 && !video) || undefined}
      data-tint={look.tint === DEFAULT_LOOK.tint ? undefined : look.tint}
      data-options={(choosing && state.phase === 'recording') || undefined}
      data-command={(!look.compact && !mini) || undefined}
      data-mini={mini || undefined}
      data-capture-menu={(captureMenu && state.phase === 'idle') || undefined}
      data-low={(lowPos ?? state.low ?? look.low) || undefined}
      data-drag={anyDragActive || undefined}
      style={{
        ...(look.opacity < 100 && !video ? { '--ctl-alpha': look.opacity / 100 } : null),
        ...(state.phase === 'recording' || state.phase === 'transcribing' ? { '--ctl-lines': look.lines } : null),
      } as CSSProperties}
      onDragEnter={(e) => {
        if (state.phase === 'idle' && e.dataTransfer?.types?.some((t) => t === 'Files' || t === 'text/plain' || t === 'text/uri-list')) {
          e.preventDefault();
          setHtmlDragActive(true);
        }
      }}
      onDragOver={(e) => {
        if (state.phase === 'idle' && e.dataTransfer?.types?.some((t) => t === 'Files' || t === 'text/plain' || t === 'text/uri-list')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (!htmlDragActive) setHtmlDragActive(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHtmlDragActive(false);
      }}
      onDrop={(e) => {
        if (state.phase !== 'idle') return;
        const files = Array.from(e.dataTransfer?.files ?? []);
        const droppedText = e.dataTransfer?.getData('text/plain')?.trim();
        if (!files.length && !droppedText) return;
        e.preventDefault();
        setHtmlDragActive(false);
        if (files.length) {
          void saveDroppedOrPastedFiles(files);
        } else if (droppedText) {
          if (!tauri()) flashBarStamp('Saved note');
          else void invoke('save_note', { text: droppedText }).then(() => flashBarStamp('Saved note')).catch((err) => setActionError(hudError(err, 'Couldn’t save that note')));
        }
      }}
      onMouseDown={pressSurface}
      onMouseEnter={(event) => { if (foldTimer.current !== null) { window.clearTimeout(foldTimer.current); foldTimer.current = null; } if (pointer !== 'over') overSince.current = Date.now(); setPointer('over'); if (receipt && !(event.target as HTMLElement).closest('button')) openPeek(); }}
      onMouseMove={(event) => {
        // Resting on a button (Allow, collapse) is aiming at it, not asking for the words.
        if (receipt) { if ((event.target as HTMLElement).closest('button')) cancelPeekDwell(); else openPeek(); }
        if (Date.now() - lastPointerMove.current < 1000) return;
        lastPointerMove.current = Date.now();
        if (pointer !== 'over') overSince.current = Date.now();
        setPointer('over');
        setPointerMoved((n) => n + 1);
      }}
      onMouseLeave={() => {
        // The window's own watcher folds the bar; a browser preview has none.
        if (!tauri() && expanded && !captureMenu && foldTimer.current === null) foldTimer.current = window.setTimeout(() => { foldTimer.current = null; setExpanded(false); }, 450);
        cancelPeekDwell();
        setPointer((was) => was === 'over' ? 'left' : was);
      }}
      className="launcher-scope ev eavesy-control"
    >
      {mini ? (
        <div className="ctl-mini" role="group" aria-label="Eavesy" data-agent={waiting ? true : undefined}>
          {waiting ? <span className="ctl-mini-dot" aria-hidden /> : <PencilLine className="ctl-mini-icon h-3.5 w-3.5 shrink-0" aria-hidden />}
          {waiting && !pillText && (
            <span className="ctl-mini-from" title={agentLine(waiting)}><b>{waiting.name || 'An agent'}</b>{agentLine(waiting)}</span>
          )}
          <input
            ref={pillInput}
            className="ctl-mini-input"
            value={pillText}
            disabled={pillBusy}
            aria-label={waiting ? `Reply to ${waiting.name || 'the agent'}` : 'Write a note'}
            placeholder={pillSaid ?? (waiting ? 'Reply' : 'Note, drop, or ask')}
            data-said={pillSaid ? true : undefined}
            onChange={(event) => setPillText(event.target.value)}
            onFocus={() => { if (tauri()) void invoke('focus_hud_input').catch(() => {}); }}
            onPointerDown={(event) => { if (tauri() && stillFocused(event)) void invoke('focus_hud_input').catch(() => {}); }}
            onBlur={() => { if (tauri()) void invoke('release_hud_input').catch(() => {}); }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); submitPill(event.metaKey && !waiting); }
              else if (event.key === 'Escape') { event.preventDefault(); setPillText(''); leavePill(); }
            }}
          />
          {waiting && !pillText
            ? <button type="button" className="ctl-mini-x" aria-label="Dismiss" title="Dismiss" onClick={() => { if (tauri()) void invoke('agents_dismiss', { id: waiting.id }).catch(() => {}); else setAgentItems((items) => items.slice(1)); }}><X className="h-3 w-3" /></button>
            : pillText
              ? <button type="button" className="ctl-mini-go" disabled={pillBusy} onClick={() => submitPill(false)}>{waiting ? 'Send' : 'Save'}</button>
              : <button type="button" className="ctl-mini-btn" disabled={busy} aria-label="Talk" title={`Talk (${shortcut || 'fn'})`} onClick={() => void startRecording()}><Mic className="h-3.5 w-3.5" /></button>}
          {!waiting && !pillText && doIt('ctl-mini-do')}
          {!waiting && !pillText && <button type="button" className="ctl-mini-lib" aria-label="Open Library" title={libraryTitle} onClick={() => void act('show_launcher')}>Library</button>}
          <button type="button" className="ctl-mini-more" aria-label="Open the Eavesy bar" onClick={() => openBar()}><i /><i /><i /></button>
        </div>
      ) : <div className="ctl-top">
        {state.phase === 'idle' ? top : look.compact ? top : <>{home}<div className="ctl-mid">{top}</div>{state.phase !== 'recording' && !receipt && places}{putAway}</>}
      </div>}
      {below && <div className="ctl-below" data-busy={rewriting || undefined} data-finding={finding || choosing || undefined} onMouseDown={(event) => event.stopPropagation()}>{below}</div>}
      {foot && <div className="ctl-foot" onMouseDown={(event) => event.stopPropagation()}>{foot}</div>}
      {size === 'meeting' && <span className="ctl-grip" aria-hidden title="Drag to resize" onMouseDown={pressGrip} />}
    </div>
  );
}

/** One thing an agent has waiting (`agents::queue::Item`, the fields the pill reads). */
type AgentItem = { id: number; session_id: string; name: string; kind: string; summary: string | null; message: string | null };
function agentLine(item: AgentItem): string {
  return (item.summary ?? item.message ?? (item.kind === 'approval' ? 'Needs your approval' : 'Is waiting for you')).replace(/\s+/g, ' ').trim();
}

type MeetingOverview = { tldr: string; decisions: { text: string }[]; actionItems: { text: string; owner?: string | null; due?: string | null }[]; openQuestions: { text: string }[] };
type AskTurn = { role: 'user' | 'assistant'; content: string };
type MeetingTab = 'transcript' | 'overview' | 'ask';

/** An overview as the Mac app hands it over; anything that isn't a list of items with text is dropped. */
function overviewFrom(value: unknown): MeetingOverview | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const items = <T extends { text: string }>(list: unknown): T[] => Array.isArray(list)
    ? list.filter((item): item is T => !!item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string' && !!(item as { text: string }).text.trim())
    : [];
  return { tldr: typeof raw.tldr === 'string' ? raw.tldr : '', decisions: items(raw.decisions), actionItems: items(raw.actionItems), openQuestions: items(raw.openQuestions) };
}

/** What was said in the last two minutes, for a question: the cloud's transcript runs about a minute behind. */
function justHeard(rows: LiveRow[]): string {
  const last = rows[rows.length - 1]?.startMs ?? 0;
  return rows.filter((row) => row.startMs >= last - 120_000 && row.text.trim()).map((row) => `${row.label ? `${row.label}: ` : ''}${row.text.trim()}`).join('\n');
}

/** How often the overview is read again while it is open: the cloud rewrites it every few minutes of talk. */
const OVERVIEW_EVERY_MS = 45_000;

/**
 * The meeting's box: everything said so far, the notes written so far, and
 * a place to type a question about any of it. Typed, never spoken: the
 * microphone is in the meeting.
 */
function MeetingPanel({ sessionId, rows, startedAtMs, empty, releaseKeys }: { sessionId: string | null; rows: LiveRow[]; startedAtMs: number | null; empty: string; releaseKeys: () => void }) {
  const [tab, setTab] = useState<MeetingTab>('transcript');
  const [overview, setOverview] = useState<MeetingOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [overviewLoaded, setOverviewLoaded] = useState(false);
  const [thread, setThread] = useState<AskTurn[]>([]);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const answers = useRef<HTMLDivElement>(null);
  const session = useRef(sessionId);
  session.current = sessionId;

  useEffect(() => {
    if (tab !== 'overview' || !sessionId) return;
    let disposed = false;
    const load = () => {
      if (!tauri()) { setOverview(new URLSearchParams(window.location.search).has('quiet') ? null : PREVIEW_OVERVIEW); setOverviewLoaded(true); return; }
      void invoke('meeting_overview', { sessionId })
        .then((value) => { if (!disposed) { setOverview(overviewFrom(value)); setOverviewError(null); setOverviewLoaded(true); } })
        .catch((error: unknown) => { if (!disposed) { setOverviewError(hudError(error, 'Couldn’t read the notes. Trying again shortly.')); setOverviewLoaded(true); } });
    };
    load();
    const timer = window.setInterval(load, OVERVIEW_EVERY_MS);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [tab, sessionId]);

  useLayoutEffect(() => { if (answers.current) answers.current.scrollTop = answers.current.scrollHeight; }, [thread, asking, askError, tab]);

  const ask = () => {
    const question = draft.trim();
    if (!question || asking || !sessionId) return;
    const messages: AskTurn[] = [...thread, { role: 'user', content: question }];
    setThread(messages);
    setDraft('');
    setTab('ask');
    setAsking(true);
    setAskError(null);
    const answer = tauri()
      ? invoke('ask_meeting', { sessionId, messages: messages.slice(-20), heard: justHeard(rows) }) as Promise<unknown>
      : new Promise<unknown>((resolve, reject) => window.setTimeout(() => new URLSearchParams(window.location.search).has('askfails') ? reject(new Error('Eavesy couldn’t answer that. Try again?')) : resolve('At 2:06 they said the annual plan comes to eighteen a seat, held for two years.'), 700));
    void answer
      .then((reply) => { if (session.current === sessionId) setThread((was) => [...was, { role: 'assistant', content: String(reply) }]); })
      .catch((error: unknown) => {
        if (session.current !== sessionId) return;
        // The question goes back in the box, so trying again is one press.
        setThread((was) => was.slice(0, -1));
        setDraft((now) => now || question);
        setAskError(hudError(error, 'Eavesy couldn’t answer that. Try again?'));
      })
      .finally(() => { if (session.current === sessionId) setAsking(false); });
  };

  const tabs: [MeetingTab, string][] = [['transcript', 'Transcript'], ['overview', 'Overview'], ['ask', 'Ask']];
  return (
    <>
      <div className="ctl-tabs" role="tablist" aria-label="Meeting">
        {tabs.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={tab === id} className="ctl-tab" onClick={() => setTab(id)}>{label}</button>)}
      </div>
      <div className="ctl-pane" role="tabpanel">
        {tab === 'transcript' && <MeetingTranscript rows={rows} startedAtMs={startedAtMs} empty={empty} />}
        {tab === 'overview' && (overview && (overview.tldr || overview.decisions.length || overview.actionItems.length || overview.openQuestions.length)
          ? <div className="ctl-meeting ctl-overview" tabIndex={0}>
              {overview.tldr && <p>{overview.tldr}</p>}
              {overview.decisions.length > 0 && <><h3>Decisions</h3><ul>{overview.decisions.map((item, i) => <li key={i}>{item.text}</li>)}</ul></>}
              {overview.actionItems.length > 0 && <><h3>Action items</h3><ul>{overview.actionItems.map((item, i) => <li key={i}>{item.owner ? <b>{item.owner}: </b> : null}{item.text}{item.due ? ` (${item.due})` : ''}</li>)}</ul></>}
              {overview.openQuestions.length > 0 && <><h3>Open questions</h3><ul>{overview.openQuestions.map((item, i) => <li key={i}>{item.text}</li>)}</ul></>}
            </div>
          : <p className="ctl-meeting-empty" role="status">{overviewError ?? (overviewLoaded ? 'The first notes are written a few minutes into the meeting, then kept up to date as it goes.' : 'Reading the notes…')}</p>)}
        {tab === 'ask' && (thread.length || asking || askError
          ? <div ref={answers} className="ctl-meeting ctl-asks" role="log" aria-label="Questions and answers" tabIndex={0}>
              {thread.map((turn, i) => <p key={i} className="ctl-ask" data-role={turn.role}>{turn.content}</p>)}
              {asking && <p className="ctl-ask ctl-quiet" data-role="assistant" role="status">Looking through the meeting<span className="ctl-dots" aria-hidden><i /><i /><i /></span></p>}
              {askError && <p className="ctl-ask ctl-warn" role="alert">{askError}</p>}
            </div>
          : <p className="ctl-meeting-empty">Type a question about this meeting, such as “What did they say about pricing?” or “What have I agreed to do?”. It is answered from everything said so far.</p>)}
      </div>
      <form className="ctl-askbar" onSubmit={(event) => { event.preventDefault(); ask(); }}>
        <input ref={input} type="text" value={draft} maxLength={2000} disabled={!sessionId} placeholder="Ask about this meeting…" aria-label="Ask about this meeting" autoComplete="off" spellCheck
          onChange={(event) => setDraft(event.target.value)}
          onFocus={() => { if (sessionId && tauri()) void invoke('focus_preview_editor', { sessionId }).catch(() => {}); }}
          onPointerDown={(event) => { if (sessionId && tauri() && stillFocused(event)) void invoke('focus_preview_editor', { sessionId }).catch(() => {}); }}
          onBlur={() => { window.setTimeout(() => { if (document.hasFocus() && document.activeElement !== input.current) releaseKeys(); }, 0); }}
          onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); input.current?.blur(); } }} />
        <button type="submit" className="ctl-btn ctl-icon ctl-send" disabled={!draft.trim() || asking || !sessionId} aria-label="Ask" title="Ask (return)"><ArrowUp className="h-3.5 w-3.5" /></button>
      </form>
    </>
  );
}

/** "4:05" into the recording, or "1:02:07" past the hour. */
function stamp(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const rest = `${String(Math.floor((total % 3600) / 60)).padStart(hours ? 2 : 1, '0')}:${String(total % 60).padStart(2, '0')}`;
  return hours ? `${hours}:${rest}` : rest;
}

/** One speaker's run of lines, so the transcript reads as turns rather than fragments. */
function turnsFrom(rows: LiveRow[]): { label: string | null; startMs: number; text: string; provisional: boolean }[] {
  const turns: { label: string | null; startMs: number; text: string; provisional: boolean }[] = [];
  for (const row of rows) {
    const text = row.text.trim();
    if (!text) continue;
    const last = turns[turns.length - 1];
    // A long turn breaks every minute, so there is always a time to scroll back to.
    if (last && last.label === row.label && row.startMs - last.startMs < 60_000) {
      last.text += ` ${text}`;
      last.provisional = row.provisional;
    } else turns.push({ label: row.label, startMs: row.startMs, text, provisional: row.provisional });
  }
  return turns;
}

/**
 * Everything said so far in a meeting, to read and scroll back through. It
 * follows the newest words until you scroll up, then stays where you are.
 */
const MeetingTranscript = memo(function MeetingTranscript({ rows, startedAtMs, empty }: { rows: LiveRow[]; startedAtMs: number | null; empty: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const turns = useMemo(() => turnsFrom(rows), [rows]);
  useLayoutEffect(() => {
    if (following && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [turns, following]);
  const latest = () => { setFollowing(true); if (box.current) box.current.scrollTop = box.current.scrollHeight; };
  if (!turns.length) return <p className="ctl-meeting-empty" role="status">{empty}</p>;
  return (
    <>
      <div ref={box} className="ctl-meeting" role="log" aria-label="Meeting transcript" tabIndex={0}
        onScroll={(event) => { const el = event.currentTarget; setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 24); }}>
        {turns.map((turn, index) => (
          <p key={`${turn.startMs}:${turn.label ?? ''}:${index}`} className="ctl-turn" data-who={turn.label === 'You' ? 'you' : turn.label ? 'others' : undefined} data-live={turn.provisional || undefined}>
            <span className="ctl-turn-head"><b>{turn.label ?? 'Speaker'}</b><time title={startedAtMs ? new Date(startedAtMs + turn.startMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : undefined}>{stamp(turn.startMs)}</time></span>
            {turn.text}
          </p>
        ))}
      </div>
      {!following && <button type="button" className="ctl-btn ctl-latest" onClick={latest}><ArrowDown className="h-3 w-3" />Latest</button>}
    </>
  );
});

/** Fades the editor's last line while more words are below it: Mac scrollbars hide until you scroll. */
function markMore(editor: HTMLTextAreaElement) {
  const more = editor.scrollTop + editor.clientHeight < editor.scrollHeight - 2;
  editor.closest('.ctl-below')?.toggleAttribute('data-more', more);
}

/** Recording was asked for, and the mic is not live yet. */
function isOpening(state: HudState): boolean {
  return state.phase === 'recording' && !state.sessionId;
}

function MicState({ heard, silent }: { heard: boolean; silent: boolean }) {
  const label = silent ? 'No microphone audio is arriving' : heard ? 'Mic active' : 'Mic quiet';
  const Icon = silent ? MicOff : Mic;
  return <span className="ctl-mic" data-heard={heard || undefined} data-silent={silent || undefined} role="img" aria-label={label} title={silent ? 'No microphone audio is arriving. Check the input in System Settings → Sound.' : label}><Icon className="h-3.5 w-3.5" />{silent && <span>No mic</span>}</span>;
}

/**
 * Highlight, on a screen recording: one button opens the highlighter over the
 * screen and closes it again. Clicks are noted on their own. Highlights are
 * manila, never coral.
 */
function Marking({ state, act }: { state: MarkingState; act: (cmd: string, args?: Record<string, unknown>) => void }) {
  const count = state.marks.length;
  const open = !!state.tool;
  return (
    <>
      <span className="ctl-sep" aria-hidden />
      <button type="button" aria-pressed={open} onClick={() => act('toggle_marking')} className="ctl-btn ctl-marker"
        title={open ? 'Close the highlighter and go back to clicking (esc)' : `Highlight something on screen: click it, or drag a box around it${state.shortcut ? ` (${state.shortcut})` : ''}`}>
        <Highlighter className="h-3.5 w-3.5" />{open ? 'Done' : 'Highlight'}{open ? <kbd className="ctl-kbd">esc</kbd> : state.shortcut && <kbd className="ctl-kbd">{state.shortcut}</kbd>}
      </button>
      {count > 0 && <span className="ctl-tag" role="img" title={`${count} ${count === 1 ? 'highlight' : 'highlights'} · ${clicksLabel(state.clicks)} noted`} aria-label={`${count} ${count === 1 ? 'highlight' : 'highlights'}`}>{count}</span>}
    </>
  );
}

/** A rubber stamp: what just happened to the capture. */
function Stamp({ tone, fit, title, children }: { tone: 'leaf' | 'manila' | 'warn' | 'agent'; fit?: boolean; title?: string; children: ReactNode }) {
  return <span className="ctl-stamp" data-tone={tone} data-fit={fit || undefined} title={title} role="status">{tone === 'leaf' && <Check className="h-3 w-3" strokeWidth={3} />}{fit ? <span className="ctl-stamp-text">{children}</span> : children}</span>;
}

/**
 * Bars that move with the voice: tall while words are arriving, a low idle sway
 * in the quiet. A caption lifts them and they settle on their own, straight on
 * the element: the rest of the bar has nothing to redraw for it.
 */
function VoiceBars({ sessionId }: { sessionId: string | null }) {
  const bars = useRef<HTMLSpanElement>(null);
  const settling = useRef<number | undefined>(undefined);
  const still = () => { window.clearInterval(settling.current); settling.current = undefined; bars.current?.style.setProperty('--lvl', '0'); };
  useEffect(() => still, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps
  // The words themselves come through `useLiveLines`.
  useEvent('recording:caption', (payload) => {
    const caption = payload as LiveCaption;
    if (!sessionId || caption.sessionId !== sessionId || !caption.text.trim()) return;
    still();
    let level = 1;
    bars.current?.style.setProperty('--lvl', '1');
    settling.current = window.setInterval(() => {
      level *= 0.72;
      if (level < 0.05) still(); else bars.current?.style.setProperty('--lvl', level.toFixed(2));
    }, 140);
  });
  return (
    <span ref={bars} className="ctl-bars" aria-hidden style={{ '--lvl': 0 } as CSSProperties}>
      <i /><i /><i /><i /><i />
    </span>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('#root not found');

createRoot(root).render(
  <StrictMode>
    <Hud />
  </StrictMode>,
);
