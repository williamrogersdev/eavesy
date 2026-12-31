'use client';

import {
  AppWindow,
  ArrowLeft,
  ArrowUp,
  Calculator,
  Camera,
  ClipboardPaste,
  Copy,
  CornerDownLeft,
  ExternalLink,
  File,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  Folder,
  FolderDown,
  FolderOpen,
  Globe,
  History,
  Mic,
  Pin,
  PinOff,
  Radio,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Square,
  StickyNote,
  Video,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  useLayoutEffect,
} from 'react';
import { flushSync } from 'react-dom';
import {
  cancelCapture,
  captureScreenshot,
  getCaptureStatus,
  onCaptureState,
  saveImage,
  saveNote,
  stopCapture,
  type CaptureStatus,
  copyText,
  errMsg,
  fileIconUrl,
  getSpotlightSnapshot,
  hideSpotlight,
  isDesktop,
  onRecordingsUpdated,
  onSpotlightAppsUpdated,
  onSpotlightOpened,
  openSpotlightApp,
  openSpotlightFile,
  openSpotlightUrl,
  openConversation,
  openWebApp,
  pasteClip,
  pasteToFrontmost,
  recordSpotlightUsage,
  refreshSpotlightApps,
  revealInFinder,
  searchSpotlightFiles,
  showClipboard,
  showCapture,
  showLauncher,
  openSettingsWindow,
  startAudioCapture,
  startScreenCapture,
  sendToAssistant,
  talkToAssistant,
  toggleSpotlightFavorite,
  type FileResult,
  type MacApp,
  type SpotlightSnapshot,
  type VoicePrompt,
  type SpotlightUsageRow,
} from '@/lib/desktop/bridge';
import { holdsPaste, pastedNote, withPaste, wordsOverFiles, type PastedNote } from './pasted-note';
import { plainTranscript } from '@/components/launcher/history-model';
import { evaluateCalculation, type CalcResult } from '@/lib/launcher/calculator';
import { ActivityHead, ActivityMenu, ActivityPanel } from './activity-panel';
import { SpotlightAnswer, useConversation } from './spotlight-answer';
import type { Activity } from './activity-model';
import { loadRecordingPage, loadRecordings } from '@/lib/launcher/data';
import { EAVESY_ACTIONS } from '@/lib/launcher/eavesy-actions';
import { fuzzyMatch, looksLikeQuestion, parseQuickUrl, queryAffinityBonus } from '@/lib/launcher/fuzzy';
import type { Recording } from '@/lib/launcher/types';
import { cn, formatDuration } from '@/lib/utils';
import { AS_TYPED } from '@/lib/as-typed';

/* -------------------------------------------------------------------------- */
/*  Spotlight Row & Action Models                                              */
/* -------------------------------------------------------------------------- */

/** A quick note grows to about eight lines, then scrolls inside. */
const NOTE_FIELD_MAX = 200;

type SectionKey =
  | 'live'
  | 'ask'
  | 'calculator'
  | 'favorites'
  | 'suggestions'
  | 'top'
  | 'applications'
  | 'files'
  | 'captures'
  | 'commands'
  | 'web';

const SECTION_TITLES: Record<SectionKey, string> = {
  live: 'Recording now',
  ask: 'Ask or save',
  calculator: 'Calculator',
  favorites: 'Favorites',
  suggestions: 'Suggestions',
  top: 'Top hit',
  applications: 'Apps',
  files: 'Files and folders',
  captures: 'Your captures',
  commands: 'Eavesy',
  web: 'Web',
};

/** What a live recording is called in the search box. */
function liveTitle(status: CaptureStatus): string {
  switch (status.mode) {
    case 'meeting': return 'Recording meeting';
    case 'screen': return 'Recording screen';
    case 'assistant': return 'Listening for Eavesy';
    case 'dictation': return 'Dictating';
    default: return 'Recording';
  }
}

interface BuiltinCommand {
  id: string;
  title: string;
  subtitle: string;
  kindLabel: 'Command';
  keywords: string;
  icon: ReactNode;
  run: (query: string) => void | Promise<void>;
}

type SpotlightRow =
  | {
      kind: 'live';
      id: string;
      section: SectionKey;
      status: CaptureStatus & { sessionId: string };
      score: number;
    }
  | {
      kind: 'ask';
      id: string;
      section: SectionKey;
      mode: 'ask' | 'save';
      text: string;
      score: number;
    }
  | {
      kind: 'calc';
      id: string;
      section: SectionKey;
      calc: CalcResult;
      score: number;
    }
  | {
      kind: 'app';
      id: string;
      section: SectionKey;
      app: MacApp;
      indices: number[];
      score: number;
    }
  | {
      kind: 'file';
      id: string;
      section: SectionKey;
      file: FileResult;
      indices: number[];
      score: number;
    }
  | {
      kind: 'capture';
      id: string;
      section: SectionKey;
      rec: Recording;
      indices: number[];
      score: number;
    }
  | {
      kind: 'command';
      id: string;
      section: SectionKey;
      cmd: BuiltinCommand;
      isFavorite: boolean;
      indices: number[];
      score: number;
    }
  | {
      kind: 'web';
      id: string;
      section: SectionKey;
      title: string;
      subtitle: string;
      url: string;
      isDirectUrl: boolean;
      score: number;
    };

interface SpotlightAction {
  id: string;
  label: string;
  icon: ReactNode;
  shortcut?: string;
  destructive?: boolean;
  run: () => void | Promise<void>;
}

/* -------------------------------------------------------------------------- */
/*  Browser Preview Fallback Data                                              */
/* -------------------------------------------------------------------------- */

function browserDemoSnapshot(): SpotlightSnapshot {
  const now = Date.now();
  const demo = (
    name: string,
    opts: { running?: boolean; fav?: boolean; favOrder?: number; useCount: number; minsAgo: number },
  ): MacApp => ({
    id: `app:/Applications/${name}.app`,
    name,
    path: `/Applications/${name}.app`,
    bundleId: `com.example.${name.toLowerCase().replace(/\s+/g, '')}`,
    category: null,
    iconPath: null,
    isRunning: !!opts.running,
    isActive: false,
    pid: opts.running ? 1000 : null,
    lastUsedMs: now - opts.minsAgo * 60_000,
    useCount: opts.useCount,
    launchCount: Math.min(20, opts.useCount),
    frecency: opts.useCount / 10,
    isFavorite: !!opts.fav,
    favoriteOrder: opts.favOrder ?? null,
    queryAffinities: {},
    smartScore: 100 + opts.useCount / 50 - opts.minsAgo * 0.1,
  });

  const apps = [
    demo('Brave Browser', { fav: true, favOrder: 0, running: true, useCount: 1800, minsAgo: 4 }),
    demo('Google Chrome', { fav: true, favOrder: 1, running: true, useCount: 4200, minsAgo: 2 }),
    demo('ChatGPT', { running: true, useCount: 310, minsAgo: 5 }),
    demo('Slack', { running: true, useCount: 240, minsAgo: 7 }),
    demo('Eavesy', { running: true, useCount: 190, minsAgo: 1 }),
    demo('Claude', { running: true, useCount: 280, minsAgo: 3 }),
    demo('Gemini', { running: false, useCount: 110, minsAgo: 40 }),
    demo('Terminal', { running: false, useCount: 95, minsAgo: 90 }),
    demo('System Settings', { running: false, useCount: 42, minsAgo: 200 }),
    demo('Finder', { running: true, useCount: 520, minsAgo: 12 }),
  ];

  return {
    apps,
    usage: {},
    favorites: apps.filter((a) => a.isFavorite).map((a) => a.id),
    refreshedAtMs: now,
  };
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function HighlightedText({ text, indices }: { text: string; indices: number[] }) {
  if (!indices.length) return <>{text}</>;
  const set = new Set(indices);
  const parts: ReactNode[] = [];
  let start = 0;
  let inMatch = set.has(0);

  for (let i = 1; i <= text.length; i++) {
    const matched = i < text.length ? set.has(i) : !inMatch;
    if (matched !== inMatch) {
      const slice = text.slice(start, i);
      parts.push(
        inMatch ? (
          <mark
            key={start}
            className="bg-transparent font-bold text-foreground"
          >
            {slice}
          </mark>
        ) : (
          <span key={start}>{slice}</span>
        ),
      );
      start = i;
      inMatch = matched;
    }
  }
  return <>{parts}</>;
}

function fileIcon(file: FileResult): ReactNode {
  if (file.isDir) return <Folder className="h-4 w-4 text-[var(--ev-ink-2)]" />;
  const ext = file.extension?.toLowerCase();
  if (!ext) return <File className="h-4 w-4 text-muted-foreground" />;
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'heic', 'avif'].includes(ext)) {
    return <FileImage className="h-4 w-4 text-[var(--ev-ink-2)]" />;
  }
  if (['mp4', 'mov', 'mkv', 'webm'].includes(ext)) {
    return <FileVideo className="h-4 w-4 text-[var(--ev-ink-2)]" />;
  }
  if (['m4a', 'mp3', 'wav', 'aac', 'flac'].includes(ext)) {
    return <FileAudio className="h-4 w-4 text-[var(--ev-ink-2)]" />;
  }
  if (
    ['ts', 'tsx', 'js', 'jsx', 'rs', 'swift', 'py', 'go', 'json', 'toml', 'yaml', 'yml', 'sql', 'html', 'css'].includes(
      ext,
    )
  ) {
    return <FileCode2 className="h-4 w-4 text-[var(--ev-ink-2)]" />;
  }
  return <FileText className="h-4 w-4 text-muted-foreground" />;
}

function captureIcon(rec: Recording): ReactNode {
  if (rec.hasVideo || rec.source === 'screen') return <Video className="h-4 w-4 text-[var(--ev-ink-2)]" />;
  if (rec.source === 'screenshot' || rec.source === 'image') return <Camera className="h-4 w-4 text-[var(--ev-ink-2)]" />;
  if (rec.source === 'both' || rec.source === 'system') return <Radio className="h-4 w-4 text-[var(--ev-ink-2)]" />;
  if (rec.source === 'note') return <FileText className="h-4 w-4 text-[var(--ev-ink-2)]" />;
  return <Mic className="h-4 w-4 text-[var(--ev-ink-2)]" />;
}

function formatRelative(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  const min = Math.round(diff / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day < 7) return `${day}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function primaryActionLabel(row: SpotlightRow | undefined): string {
  if (!row) return 'Open';
  switch (row.kind) {
    case 'live':
      return 'Stop recording';
    case 'ask':
      return row.mode === 'ask' ? 'Ask Eavesy' : 'Save note';
    case 'calc':
      return 'Copy answer';
    case 'app':
      return 'Open';
    case 'file':
      return row.file.isDir ? 'Open folder' : 'Open file';
    case 'capture':
      return row.rec.transcript ? 'Copy transcript' : 'Open capture';
    case 'command':
      return 'Run';
    case 'web':
      return row.isDirectUrl ? 'Open URL' : 'Search Google';
  }
}

function commandSmartScore(usage: SpotlightUsageRow | undefined): number {
  if (!usage) return 0;
  const ageMin = Math.max(0, (Date.now() - usage.lastUsedAt) / 60_000);
  const recency = ageMin < 30 ? 40 : ageMin < 1440 ? 20 : 6;
  return Math.min(160, usage.frecency * 28) + recency;
}

/* -------------------------------------------------------------------------- */
/*  Spotlight Component                                                        */
/* -------------------------------------------------------------------------- */

export function Spotlight() {
  const desktop = isDesktop();
  const inputId = useId();
  const listboxId = useId();

  const [snapshot, setSnapshot] = useState<SpotlightSnapshot>(() =>
    desktop ? { apps: [], usage: {}, favorites: [], refreshedAtMs: 0 } : browserDemoSnapshot(),
  );
  const [recordings, setRecordings] = useState<Recording[]>([]);
  const [files, setFiles] = useState<FileResult[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);

  const [voicePrompt, setVoicePrompt] = useState<VoicePrompt>();
  const [workText, setWorkText] = useState('');
  const [activity, setActivity] = useState<Activity | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [actionsQuery, setActionsQuery] = useState('');
  const [actionsSel, setActionsSel] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  // You're asking Eavesy: the bar takes your question and its answer grows below.
  const [asking, setAsking] = useState(false);
  const [opened, setOpened] = useState(0);
  const conversation = useConversation();
  const busy = useRef(false);
  // As the answer is drawn, not after: Return pressed the moment it shows is sent, not refused.
  useLayoutEffect(() => { busy.current = conversation.thread.busy; }, [conversation.thread.busy]);
  // The note just saved, kept on screen with the way back to it until the next save or Dismiss.
  const [savedNote, setSavedNote] = useState<{ text: string; id: string } | null>(null);
  // Set by the Quick note shortcut: "Save as note" comes first until the next open.
  const [openMode, setOpenMode] = useState<'note' | null>(null);
  // What a quick note says so far. Leaving the window keeps it for the next quick note, also when
  // a search came in between; saving or clearing it ends it.
  const noteDraft = useRef('');
  const openModeNow = useRef(openMode);
  useEffect(() => {
    openModeNow.current = openMode;
    if (openMode === 'note') noteDraft.current = query;
  }, [openMode, query]);
  // A note pasted into the search, kept whole: the field can only show one line.
  const [pasted, setPasted] = useState<PastedNote | null>(null);
  useEffect(() => { if (!query) setPasted(null); }, [query]);
  const [capture, setCapture] = useState<CaptureStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Bumped when captures change, so the capture search runs again.
  const [capturesStamp, setCapturesStamp] = useState(0);

  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  // A quick note is written in a field that wraps and grows, so a long one stays readable.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!(el instanceof HTMLTextAreaElement)) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, NOTE_FIELD_MAX)}px`;
  }, [openMode, query]);
  const actionsInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fileSearchSeq = useRef(0);
  const toastTimer = useRef<number | null>(null);

  const flash = useCallback((msg: string, ms = 1800) => {
    setToast(msg);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, ms);
  }, []);

  const runTask = useCallback(
    (task: () => void | Promise<void>, fallback = 'Could not complete action') => {
      void Promise.resolve()
        .then(task)
        .catch((error: unknown) => flash(errMsg(error, fallback), 4500));
    },
    [flash],
  );

  const focusField = useCallback((stay = false) => {
    const field = inputRef.current;
    field?.focus({ preventScroll: true });
    // The next key replaces an old search, but goes on with a note: at its end, or where the caret
    // was while the window stayed open. The Mac's web view forgets the caret once the window hides.
    if (!(field instanceof HTMLTextAreaElement)) field?.select();
    else if (!stay) field.setSelectionRange(field.value.length, field.value.length);
  }, []);
  // The note's field and the search's replace each other, and the keys go to the new one.
  useLayoutEffect(() => focusField(), [openMode, focusField]);
  const focusSearch = useCallback(() => { requestAnimationFrame(() => focusField()); }, [focusField]);

  const loadAllData = useCallback(async () => {
    if (!desktop) {
      setSnapshot(browserDemoSnapshot());
      setRecordings(await loadRecordings(Date.now()));
      return;
    }
    // Captures come from the local store's own search (see below), never demo data.
    const [snap, status] = await Promise.all([getSpotlightSnapshot(), getCaptureStatus().catch(() => null)]);
    if (snap) setSnapshot(snap);
    setCapture(status);
  }, [desktop]);

  // Initial load + background update subscriptions
  useEffect(() => {
    runTask(loadAllData, 'Could not load apps');
    focusSearch();
    let disposed = false;
    const unlisteners: (() => void)[] = [];

    runTask(async () => {
      const offs = await Promise.all([
        onSpotlightOpened((opening) => {
          // Already open with nothing new to show: keep what's typed.
          const keep = opening.wasVisible && !opening.query && !opening.prompt && (!opening.mode || opening.mode === openModeNow.current);
          // Drawn before the keys go to the field: a note's field is another one than the search's,
          // and words typed straight after the shortcut must land in it.
          flushSync(() => {
            if (!keep) {
              setWorkText(opening.prompt?.instruction ?? '');
              setVoicePrompt(opening.prompt);
              setActivity(opening.prompt ? 'Ask' : null);
              setQuery(opening.query ?? (opening.mode === 'note' ? noteDraft.current : ''));
              setOpenMode(opening.mode === 'note' ? 'note' : null);
              // Eavesy still working on what you asked is what you came back for.
              setAsking(opening.mode === 'talk' || (!opening.mode && !opening.query && !opening.prompt && busy.current));
              // A confirmation from an earlier visit is no longer news.
              setSavedNote(null);
              setFiles([]);
              setSelected(0);
            }
            setOpened((n) => n + 1);
            setActionsOpen(false);
            setActionsQuery('');
          });
          focusField(keep);
          runTask(loadAllData);
        }),
        onSpotlightAppsUpdated(() => {
          runTask(async () => {
            const snap = await getSpotlightSnapshot();
            if (!disposed && snap) setSnapshot(snap);
          });
        }),
        onRecordingsUpdated(() => {
          if (!disposed) setCapturesStamp((n) => n + 1);
        }),
        onCaptureState((status) => {
          if (disposed) return;
          setCapture(status);
          if (status.phase === 'failed' && status.message) flash(status.message, 4500);
        }),
      ]);
      if (disposed) offs.forEach((off) => off());
      else unlisteners.push(...offs);
    });

    return () => {
      disposed = true;
      unlisteners.forEach((off) => off());
    };
  }, [flash, focusField, focusSearch, loadAllData, runTask]);

  // Your captures, searched in the local store: recent ones while the box is empty.
  useEffect(() => {
    if (!desktop) return;
    const trimmed = query.trim();
    if (openMode === 'note' || trimmed.startsWith('/') || trimmed.startsWith('~')) {
      setRecordings([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      loadRecordingPage(0, trimmed, 'all')
        .then((page) => { if (!cancelled) setRecordings(page.items.slice(0, trimmed ? 6 : 5)); })
        .catch(() => { if (!cancelled) setRecordings([]); });
    }, trimmed ? 110 : 0);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [desktop, openMode, query, capturesStamp]);

  const live = capture?.phase === 'recording' && capture.sessionId ? capture : null;
  const listeningTo = live?.mode === 'assistant' ? live.sessionId : null;
  const writing = capture?.mode === 'assistant' && capture.phase === 'transcribing' && !conversation.thread.busy;

  /** Asks Eavesy here: the answer grows below the bar. The words come back if they couldn't be sent. False: nothing was asked. */
  const ask = useCallback((text: string) => {
    if (!text.trim()) return false;
    if (busy.current) {
      flash('Eavesy is still answering.', 4000);
      return false;
    }
    setActivity(null);
    setVoicePrompt(undefined);
    setAsking(true);
    setQuery('');
    focusSearch();
    sendToAssistant(text).catch((error: unknown) => {
      setQuery((typed) => typed || text);
      flash(errMsg(error, 'Couldn’t send that'), 5000);
    });
    return true;
  }, [flash, focusSearch]);

  const talk = useCallback(() => {
    setAsking(true);
    runTask(talkToAssistant, 'Couldn’t open the mic');
    focusSearch();
  }, [focusSearch, runTask]);

  const backToSearch = useCallback(() => {
    setAsking(false);
    setQuery('');
    setSelected(0);
    focusSearch();
  }, [focusSearch]);
  // A clock for the live row's elapsed time, running only while something records.
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);

  // Debounced live Spotlight file search (`mdfind` / `~/...` browsing)
  useEffect(() => {
    const trimmed = query.trim();
    const isPath = trimmed.startsWith('/') || trimmed.startsWith('~');
    if (!desktop || openMode === 'note' || (!isPath && trimmed.length < 2)) {
      setFiles([]);
      setFilesLoading(false);
      return;
    }

    const seq = ++fileSearchSeq.current;
    setFilesLoading(true);
    const timer = window.setTimeout(() => {
      void searchSpotlightFiles(trimmed, isPath ? 18 : 10)
        .then((hits) => {
          if (fileSearchSeq.current === seq) {
            setFiles(hits);
            setFilesLoading(false);
          }
        })
        .catch(() => {
          if (fileSearchSeq.current === seq) {
            setFiles([]);
            setFilesLoading(false);
          }
        });
    }, isPath ? 35 : 105);

    return () => window.clearTimeout(timer);
  }, [desktop, openMode, query]);

  /* ---- Built-in Eavesy & macOS System Commands --------------------------- */
  const commands = useMemo<BuiltinCommand[]>(() => {
    const runEavesy = (id: string, fn: () => void | Promise<void>) => async (q: string) => {
      await recordSpotlightUsage(id, 'command', q || undefined).catch(() => {});
      await hideSpotlight();
      await fn();
    };

    return [
      {
        id: 'cmd:capture-history',
        ...EAVESY_ACTIONS['cmd:capture-history'],
        kindLabel: 'Command',
        icon: <History className="h-4 w-4 text-[var(--ev-ink-2)]" />,
        run: runEavesy('cmd:capture-history', () => showLauncher()),
      },
      {
        id: 'cmd:clipboard-history',
        title: 'Clipboard History',
        subtitle: 'Browse and paste recently copied items',
        kindLabel: 'Command',
        keywords: 'clipboard history copy paste snippets recent',
        icon: <ClipboardPaste className="h-4 w-4 text-[var(--ev-ink-2)]" />,
        run: runEavesy('cmd:clipboard-history', () => showClipboard('clipboard')),
      },
      {
        id: 'cmd:screenshot-history',
        ...EAVESY_ACTIONS['cmd:screenshot-history'],
        kindLabel: 'Command',
        icon: <Camera className="h-4 w-4 text-[var(--ev-ink-2)]" />,
        run: runEavesy('cmd:screenshot-history', () => showClipboard('screenshots')),
      },
      {
        id: 'cmd:downloads',
        ...EAVESY_ACTIONS['cmd:downloads'],
        kindLabel: 'Command',
        icon: <FolderDown className="h-4 w-4 text-[var(--ev-ink-2)]" />,
        run: runEavesy('cmd:downloads', () => showClipboard('downloads')),
      },
      {
        id: 'cmd:record-meeting',
        ...EAVESY_ACTIONS['cmd:record-meeting'],
        kindLabel: 'Command',
        icon: <Radio className="h-4 w-4 text-[var(--ev-ink-2)]" />,
        run: runEavesy('cmd:record-meeting', async () => {
          await startAudioCapture('mixed');
        }),
      },
      {
        id: 'cmd:dictate',
        ...EAVESY_ACTIONS['cmd:dictate'],
        kindLabel: 'Command',
        icon: <Mic className="h-4 w-4 text-[var(--ev-ink-2)]" />,
        run: runEavesy('cmd:dictate', async () => {
          await startAudioCapture('mic');
        }),
      },
      {
        id: 'cmd:screenshot',
        ...EAVESY_ACTIONS['cmd:screenshot'],
        kindLabel: 'Command',
        icon: <Camera className="h-4 w-4 text-[var(--ev-ink-2)]" />,
        run: runEavesy('cmd:screenshot', async () => {
          await captureScreenshot();
        }),
      },
      {
        id: 'cmd:record-screen',
        ...EAVESY_ACTIONS['cmd:record-screen'],
        kindLabel: 'Command',
        icon: <Video className="h-4 w-4 text-[var(--ev-ink-2)]" />,
        run: runEavesy('cmd:record-screen', async () => {
          await startScreenCapture(true);
        }),
      },
      {
        id: 'cmd:paste-clip',
        title: 'Save Clipboard to Eavesy',
        subtitle: 'Store copied text or image in capture history',
        kindLabel: 'Command',
        keywords: 'clipboard paste save clip snippet',
        icon: <ClipboardPaste className="h-4 w-4 text-[var(--ev-ink-2)]" />,
        run: async (q) => {
          await recordSpotlightUsage('cmd:paste-clip', 'command', q || undefined).catch(() => {});
          await pasteClip();
          flash('Saved clipboard to Eavesy');
        },
      },
      {
        id: 'cmd:settings',
        title: 'Eavesy Settings & Shortcuts',
        subtitle: 'Configure ⌘Space hotkey, AI MCP endpoint & account',
        kindLabel: 'Command',
        keywords: 'settings preferences hotkeys shortcuts keybinds mcp ai agents',
        icon: <Settings className="h-4 w-4 text-muted-foreground" />,
        run: runEavesy('cmd:settings', () => openSettingsWindow('shortcuts')),
      },
      {
        id: 'cmd:web-dashboard',
        title: 'Open Eavesy Web Dashboard',
        subtitle: 'Browse all meetings and summaries on eavesy.com',
        kindLabel: 'Command',
        keywords: 'dashboard web eavesy cloud meetings browser',
        icon: <Globe className="h-4 w-4 text-muted-foreground" />,
        run: runEavesy('cmd:web-dashboard', () => openWebApp()),
      },
      {
        id: 'cmd:refresh-apps',
        title: 'Refresh Installed Applications',
        subtitle: 'Rescan Mac apps, icons, and Spotlight metadata',
        kindLabel: 'Command',
        keywords: 'refresh reload rescan apps index icons',
        icon: <RefreshCw className="h-4 w-4 text-muted-foreground" />,
        run: async () => {
          const fresh = await refreshSpotlightApps();
          if (fresh) setSnapshot(fresh);
          flash('Refreshed applications');
        },
      },
    ];
  }, [flash]);

  /* ---- Smart Ranked Rows ------------------------------------------------- */
  const favoriteSet = useMemo(() => new Set(snapshot.favorites), [snapshot.favorites]);

  const rows = useMemo<SpotlightRow[]>(() => {
    const q = query.trim();
    const out: SpotlightRow[] = [];

    // Never let Return stop a recording while typing a note or query.
    if (!q && !openMode && live?.sessionId) {
      out.push({ kind: 'live', id: `live:${live.sessionId}`, section: 'live', status: { ...live, sessionId: live.sessionId }, score: 100_000 });
    }

    // 1. Empty query: Favorites, Suggestions, Eavesy commands, recent captures.
    // Quick note has one destination, even for a URL, calculation or question.
    if (openMode === 'note') {
      if (q) out.push({ kind: 'ask', id: 'ask:save', section: 'ask', mode: 'save', text: withPaste(q, pasted), score: 0 });
      return out;
    }
    if (!q) {
      const favApps = snapshot.apps
        .filter((a) => favoriteSet.has(a.id))
        .sort((a, b) => (a.favoriteOrder ?? 999) - (b.favoriteOrder ?? 999));

      for (const app of favApps) {
        out.push({
          kind: 'app',
          id: app.id,
          section: 'favorites',
          app,
          indices: [],
          score: app.smartScore + 1000,
        });
      }

      const favCmds = commands.filter((c) => favoriteSet.has(c.id));
      for (const cmd of favCmds) {
        out.push({
          kind: 'command',
          id: cmd.id,
          section: 'favorites',
          cmd,
          isFavorite: true,
          indices: [],
          score: 900,
        });
      }

      // Smart Suggestions: top recent & popular apps (already sorted by smartScore in Rust!)
      const suggestions = snapshot.apps
        .filter((a) => !favoriteSet.has(a.id))
        .slice(0, 7);
      for (const app of suggestions) {
        out.push({
          kind: 'app',
          id: app.id,
          section: 'suggestions',
          app,
          indices: [],
          score: app.smartScore,
        });
      }

      // Key Eavesy & System commands sorted by learned usage then default order
      const featuredCmds = commands
        .filter((c) => !favoriteSet.has(c.id))
        .map((cmd, idx) => ({
          cmd,
          idx,
          s: commandSmartScore(snapshot.usage[cmd.id]),
        }))
        .sort((a, b) => b.s - a.s || a.idx - b.idx)
        .slice(0, 8);
      for (const { cmd, s } of featuredCmds) {
        out.push({
          kind: 'command',
          id: cmd.id,
          section: 'commands',
          cmd,
          isFavorite: false,
          indices: [],
          score: s,
        });
      }

      // Recent Eavesy captures
      const recentRecs = [...recordings]
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, 5);
      for (const rec of recentRecs) {
        out.push({
          kind: 'capture',
          id: `rec:${rec.id}`,
          section: 'captures',
          rec,
          indices: [],
          score: rec.startedAt,
        });
      }

      return out;
    }

    // 2. Active query: Calculator + Smart Unified Ranking!
    const calc = evaluateCalculation(q);
    if (calc) {
      out.push({
        kind: 'calc',
        id: 'calc:inline',
        section: 'calculator',
        calc,
        score: 10_000,
      });
    }

    const isPathQuery = q.startsWith('/') || q.startsWith('~');

    // Score apps
    const matchedApps: SpotlightRow[] = isPathQuery
      ? []
      : snapshot.apps
          .map((app) => {
            const hit = fuzzyMatch(q, app.name, app.bundleId ?? '');
            if (!hit) return null;
            const affinity = queryAffinityBonus(q, app.queryAffinities);
            const favBoost = favoriteSet.has(app.id) ? 45 : 0;
            const runningBoost = app.isRunning ? 15 : 0;
            const popularity = Math.min(app.smartScore, 220) * 0.9;
            return {
              kind: 'app' as const,
              id: app.id,
              section: 'applications' as SectionKey,
              app,
              indices: hit.indices,
              score: hit.score + affinity + favBoost + runningBoost + popularity,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
          .sort((a, b) => b.score - a.score || a.app.name.localeCompare(b.app.name))
          .slice(0, 10);

    // Score commands
    const matchedCmds: SpotlightRow[] = isPathQuery
      ? []
      : commands
          .map((cmd) => {
            const hit = fuzzyMatch(q, cmd.title, `${cmd.subtitle} ${cmd.keywords}`);
            if (!hit) return null;
            const usage = snapshot.usage[cmd.id];
            const affinity = queryAffinityBonus(q, usage?.queryAffinities);
            const favBoost = favoriteSet.has(cmd.id) ? 45 : 0;
            const pop = commandSmartScore(usage) * 0.8;
            return {
              kind: 'command' as const,
              id: cmd.id,
              section: 'commands' as SectionKey,
              cmd,
              isFavorite: favoriteSet.has(cmd.id),
              indices: hit.indices,
              score: hit.score + affinity + favBoost + pop - 25,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
          .sort((a, b) => b.score - a.score)
          .slice(0, 8);

    // Score Eavesy captures/transcripts
    const matchedCaptures: SpotlightRow[] = isPathQuery
      ? []
      : recordings
          .map((rec) => {
            const body = `${rec.summary ?? ''} ${rec.transcript ?? ''}`;
            const hit = fuzzyMatch(q, rec.title, body);
            // On the desktop the store already matched it (words in the transcript count too).
            if (!hit && !desktop) return null;
            return {
              kind: 'capture' as const,
              id: `rec:${rec.id}`,
              section: 'captures' as SectionKey,
              rec,
              indices: hit?.indices ?? [],
              score: (hit?.score ?? 300) - 40,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
          .sort((a, b) => b.score - a.score || b.rec.startedAt - a.rec.startedAt)
          .slice(0, 6);

    // Score Spotlight files
    const matchedFiles: SpotlightRow[] = files.map((file, idx) => {
      const hit = fuzzyMatch(q, file.name, file.parentDisplay);
      return {
        kind: 'file',
        id: file.id,
        section: 'files',
        file,
        indices: hit?.indices ?? [],
        score: (hit?.score ?? 200) - idx * 5,
      };
    });

    // If path browsing, put files first; otherwise promote single clear Top Hit if strong
    if (isPathQuery) {
      out.push(...matchedFiles);
    } else {
      const topCandidates = [matchedApps[0], matchedCmds[0], matchedCaptures[0]].filter(
        (x): x is SpotlightRow => Boolean(x),
      );
      topCandidates.sort((a, b) => b.score - a.score);
      const topHit = topCandidates[0];
      const topId = !calc && topHit && topHit.score >= 520 ? topHit.id : null;

      // A pasted note can be saved directly.
      const saveFirst = holdsPaste(q, pasted);
      // A question or a sentence is for Eavesy. A word or two is a search, and Return never sends it.
      const question = !saveFirst && looksLikeQuestion(q);
      const askRows: SpotlightRow[] = calc
        ? []
        : (question ? (['ask', 'save'] as const) : (['save', 'ask'] as const)).map((mode) => ({
            kind: 'ask' as const,
            id: `ask:${mode}`,
            section: 'ask',
            mode,
            text: withPaste(q, pasted),
            score: 0,
          }));
      if (saveFirst || question) out.push(...askRows);
      if (topId && topHit) {
        out.push({ ...topHit, section: 'top' });
      }
      out.push(...matchedCmds.filter((r) => r.id !== topId));
      out.push(...matchedCaptures.filter((r) => r.id !== topId));
      if (!saveFirst && !question) out.push(...askRows);
      out.push(...matchedApps.filter((r) => r.id !== topId));
      out.push(...matchedFiles.filter((r) => r.id !== topId));
    }

    // Direct URL or Google search fallback
    const directUrl = parseQuickUrl(q);
    if (directUrl) {
      out.push({
        kind: 'web',
        id: `web:url:${directUrl}`,
        section: 'web',
        title: `Open ${directUrl}`,
        subtitle: 'Open in default browser',
        url: directUrl,
        isDirectUrl: true,
        score: 90,
      });
    } else if (!isPathQuery && !calc) {
      out.push({
        kind: 'web',
        id: 'web:google',
        section: 'web',
        title: `Search Google for “${q}”`,
        subtitle: 'Open web search in browser',
        url: `https://www.google.com/search?q=${encodeURIComponent(q)}`,
        isDirectUrl: false,
        score: 10,
      });
    }

    return out;
  }, [commands, desktop, favoriteSet, files, live, openMode, pasted, query, recordings, snapshot.apps, snapshot.usage]);

  // Keep selected index clamped when results change
  useEffect(() => {
    setSelected((prev) => Math.min(prev, Math.max(0, rows.length - 1)));
  }, [rows.length]);

  const currentRow = rows[selected];

  // Ensure highlighted row stays scrolled into view
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-row-idx="${selected}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  /* ---- Favorite Toggle Helper -------------------------------------------- */
  const handleToggleFavorite = useCallback(
    async (itemKey: string, itemKind: string, label: string) => {
      const pinned = await toggleSpotlightFavorite(itemKey, itemKind);
      const snap = await getSpotlightSnapshot();
      if (snap) setSnapshot(snap);
      flash(pinned ? `Pinned ${label} to Favorites` : `Unpinned ${label}`);
    },
    [flash],
  );

  /* ---- Primary Execution for Any Row ------------------------------------- */
  const executeRow = useCallback(
    async (row: SpotlightRow, opts?: { paste?: boolean }) => {
      const q = query.trim() || undefined;
      switch (row.kind) {
        case 'live': {
          await stopCapture(row.status.sessionId);
          flash('Stopped. Saving…');
          return;
        }
        case 'ask': {
          if (row.mode === 'ask') {
            ask(row.text);
          } else {
            const id = await saveNote(row.text);
            if (openMode === 'note') noteDraft.current = '';
            setQuery('');
            setSavedNote({ text: row.text, id });
          }
          return;
        }
        case 'calc': {
          const text = String(row.calc.formatted);
          if (opts?.paste) {
            await hideSpotlight();
            await pasteToFrontmost(text);
          } else {
            await copyText(text);
            flash(`Copied ${text}`);
            await hideSpotlight();
          }
          return;
        }
        case 'app': {
          await openSpotlightApp(row.app.path, q);
          return;
        }
        case 'file': {
          await openSpotlightFile(row.file.path, { reveal: false, query: q });
          return;
        }
        case 'capture': {
          const text = plainTranscript(row.rec.transcript ?? row.rec.summary ?? '');
          await recordSpotlightUsage(row.id, 'recording', q).catch(() => {});
          if (opts?.paste && text) {
            await hideSpotlight();
            await pasteToFrontmost(text);
            return;
          }
          if (text) {
            await copyText(text);
            flash('Transcript copied');
            await hideSpotlight();
          } else {
            await hideSpotlight();
            await showLauncher();
          }
          return;
        }
        case 'command': {
          await row.cmd.run(q ?? '');
          return;
        }
        case 'web': {
          await openSpotlightUrl(row.url);
          return;
        }
      }
    },
    [ask, flash, openMode, query],
  );

  /* ---- Contextual Actions Menu (⌘K) -------------------------------------- */
  const actions = useMemo<SpotlightAction[]>(() => {
    if (!currentRow) return [];
    const close = () => {
      setActionsOpen(false);
      focusSearch();
    };
    if (openMode === 'note') return [{
      id: 'save-note', label: 'Save note', icon: <StickyNote className="h-4 w-4" />,
      // The keyboard goes back at once: what is typed right after saving must not be lost.
      run: async () => { setActionsOpen(false); focusField(); await executeRow(currentRow); },
    }];
    const q = query.trim() || undefined;

    switch (currentRow.kind) {
      case 'live':
        return [
          {
            id: 'stop-live',
            label: 'Stop recording',
            icon: <Square className="h-4 w-4" />,
            shortcut: '↵',
            run: async () => {
              close();
              await stopCapture(currentRow.status.sessionId);
              flash('Stopped. Saving…');
            },
          },
        ];
      case 'ask':
        return [
          {
            id: 'ask-eavesy',
            label: 'Ask Eavesy',
            icon: <Sparkles className="h-4 w-4" />,
            run: () => {
              close();
              ask(currentRow.text);
            },
          },
          {
            id: 'save-note',
            label: 'Save as note',
            icon: <StickyNote className="h-4 w-4" />,
            run: async () => {
              const id = await saveNote(currentRow.text);
              if (openMode === 'note') noteDraft.current = '';
              setQuery('');
              setOpenMode(null);
              close();
              setSavedNote({ text: currentRow.text, id });
            },
          },
          {
            id: 'copy-text',
            label: 'Copy text',
            icon: <Copy className="h-4 w-4" />,
            run: async () => {
              await copyText(currentRow.text);
              close();
              flash('Copied');
            },
          },
        ];
      case 'calc':
        return [
          {
            id: 'copy-answer',
            label: `Copy answer (${currentRow.calc.formatted})`,
            icon: <Copy className="h-4 w-4" />,
            shortcut: '↵',
            run: async () => {
              await copyText(currentRow.calc.formatted);
              flash(`Copied ${currentRow.calc.formatted}`);
              close();
              await hideSpotlight();
            },
          },
          {
            id: 'paste-answer',
            label: 'Paste answer into the app you’re in',
            icon: <ClipboardPaste className="h-4 w-4" />,
            shortcut: '⌘↵',
            run: async () => {
              close();
              await hideSpotlight();
              await pasteToFrontmost(currentRow.calc.formatted);
            },
          },
        ];

      case 'app': {
        const app = currentRow.app;
        const isFav = favoriteSet.has(app.id);
        const list: SpotlightAction[] = [
          {
            id: 'open-app',
            label: 'Open',
            icon: <CornerDownLeft className="h-4 w-4" />,
            shortcut: '↵',
            run: async () => {
              close();
              await openSpotlightApp(app.path, q);
            },
          },
          {
            id: 'pin-app',
            label: isFav ? 'Unpin from favorites' : 'Pin to favorites',
            icon: isFav ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />,
            shortcut: '⌘P',
            run: async () => {
              await handleToggleFavorite(app.id, 'app', app.name);
              close();
            },
          },
          {
            id: 'reveal-app',
            label: 'Reveal in Finder',
            icon: <FolderOpen className="h-4 w-4" />,
            shortcut: '⌘⇧F',
            run: async () => {
              close();
              await openSpotlightFile(app.path, { reveal: true, query: q });
            },
          },
          {
            id: 'copy-app-path',
            label: 'Copy path',
            icon: <Copy className="h-4 w-4" />,
            shortcut: '⌘⇧C',
            run: async () => {
              await copyText(app.path);
              flash('Path copied');
              close();
            },
          },
        ];
        return list;
      }

      case 'file': {
        const file = currentRow.file;
        return [
          {
            id: 'open-file',
            label: file.isDir ? 'Open folder' : 'Open file',
            icon: <CornerDownLeft className="h-4 w-4" />,
            shortcut: '↵',
            run: async () => {
              close();
              await openSpotlightFile(file.path, { reveal: false, query: q });
            },
          },
          {
            id: 'reveal-file',
            label: 'Reveal in Finder',
            icon: <FolderOpen className="h-4 w-4" />,
            shortcut: '⌘⇧F',
            run: async () => {
              close();
              await openSpotlightFile(file.path, { reveal: true, query: q });
            },
          },
          {
            id: 'copy-file-path',
            label: 'Copy full path',
            icon: <Copy className="h-4 w-4" />,
            shortcut: '⌘⇧C',
            run: async () => {
              await copyText(file.path);
              flash('Path copied');
              close();
            },
          },
        ];
      }

      case 'capture': {
        const rec = currentRow.rec;
        const transcript = plainTranscript(rec.transcript ?? '');
        const summary = rec.summary ?? '';
        return [
          {
            id: 'copy-transcript',
            label: 'Copy transcript',
            icon: <Copy className="h-4 w-4" />,
            shortcut: '↵',
            run: async () => {
              await copyText(transcript || summary || rec.title);
              flash('Copied to clipboard');
              close();
              await hideSpotlight();
            },
          },
          {
            id: 'paste-transcript',
            label: 'Paste into the app you’re in',
            icon: <ClipboardPaste className="h-4 w-4" />,
            shortcut: '⌘↵',
            run: async () => {
              close();
              await hideSpotlight();
              await pasteToFrontmost(transcript || summary || rec.title);
            },
          },
          ...(summary
            ? [
                {
                  id: 'copy-summary',
                  label: 'Copy summary',
                  icon: <Sparkles className="h-4 w-4" />,
                  shortcut: '⌘⇧C',
                  run: async () => {
                    await copyText(summary);
                    flash('Summary copied');
                    close();
                  },
                },
              ]
            : []),
          {
            id: 'reveal-capture',
            label: 'Show its folder in Finder',
            icon: <FolderOpen className="h-4 w-4" />,
            shortcut: '⌘⇧F',
            run: async () => {
              close();
              await hideSpotlight();
              await revealInFinder(rec.id);
            },
          },
          {
            id: 'open-history',
            label: 'Open in capture history',
            icon: <History className="h-4 w-4" />,
            run: async () => {
              close();
              await hideSpotlight();
              await showLauncher();
            },
          },
        ];
      }

      case 'command': {
        const cmd = currentRow.cmd;
        const isFav = favoriteSet.has(cmd.id);
        return [
          {
            id: 'run-cmd',
            label: `Run “${cmd.title}”`,
            icon: <CornerDownLeft className="h-4 w-4" />,
            shortcut: '↵',
            run: async () => {
              close();
              await cmd.run(q ?? '');
            },
          },
          {
            id: 'pin-cmd',
            label: isFav ? 'Unpin from favorites' : 'Pin to favorites',
            icon: isFav ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />,
            shortcut: '⌘P',
            run: async () => {
              await handleToggleFavorite(cmd.id, 'command', cmd.title);
              close();
            },
          },
        ];
      }

      case 'web':
        return [
          {
            id: 'open-web',
            label: currentRow.isDirectUrl ? 'Open in browser' : 'Search Google',
            icon: <ExternalLink className="h-4 w-4" />,
            shortcut: '↵',
            run: async () => {
              close();
              await openSpotlightUrl(currentRow.url);
            },
          },
          {
            id: 'copy-url',
            label: 'Copy URL',
            icon: <Copy className="h-4 w-4" />,
            shortcut: '⌘⇧C',
            run: async () => {
              await copyText(currentRow.url);
              flash('URL copied');
              close();
            },
          },
        ];
    }
  }, [ask, currentRow, openMode, executeRow, favoriteSet, flash, focusField, focusSearch, handleToggleFavorite, query]);

  const filteredActions = useMemo(() => {
    const q = actionsQuery.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter((a) => a.label.toLowerCase().includes(q));
  }, [actions, actionsQuery]);

  useEffect(() => {
    setActionsSel((prev) => Math.min(prev, Math.max(0, filteredActions.length - 1)));
  }, [filteredActions.length]);

  const toggleActions = useCallback(() => {
    if (!currentRow) return;
    setActionsOpen((wasOpen) => {
      const next = !wasOpen;
      if (next) {
        setActionsQuery('');
        setActionsSel(0);
        requestAnimationFrame(() => actionsInputRef.current?.focus());
      } else {
        focusSearch();
      }
      return next;
    });
  }, [currentRow, focusSearch]);

  /* ---- Keyboard Navigation ----------------------------------------------- */
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      // IME-safe Enter guard (supports Safari WebKit keyCode 229 fallback)
      const composing = e.nativeEvent.isComposing || e.keyCode === 229;

      if (meta && e.key === ',') {
        e.preventDefault();
        runTask(async () => {
          await hideSpotlight();
          await openSettingsWindow('shortcuts');
        });
        return;
      }

      if (asking) {
        const field = e.target === inputRef.current;
        if (e.key === 'Enter' && !composing && field) {
          e.preventDefault();
          if (listeningTo) talk();
          else ask(withPaste(query, pasted));
        } else if (e.key === 'Escape') {
          e.preventDefault();
          // Nothing you said is sent.
          if (listeningTo) runTask(() => cancelCapture(listeningTo));
          else if (query) setQuery('');
          else runTask(hideSpotlight);
        }
        return;
      }

      if (meta && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        toggleActions();
        return;
      }

      // Actions menu owns navigation while open. Tab and ⇧Tab go back to the search box.
      if (actionsOpen) {
        if (e.key === 'Escape' || e.key === 'Tab') {
          e.preventDefault();
          setActionsOpen(false);
          focusSearch();
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          setActionsSel((s) => (filteredActions.length ? (s + 1) % filteredActions.length : 0));
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setActionsSel((s) =>
            filteredActions.length ? (s - 1 + filteredActions.length) % filteredActions.length : 0,
          );
        } else if (e.key === 'Enter' && !composing) {
          e.preventDefault();
          const act = filteredActions[actionsSel];
          if (act) runTask(act.run);
        }
        return;
      }

      // Writing a note: the arrows move through its lines, ⇧Return starts a new
      // line, and once it has several lines Return does too (⌘Return saves).
      if (openMode === 'note' && e.target === inputRef.current) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') return;
        if (e.key === 'Enter' && !composing && (e.shiftKey || e.altKey || (query.includes('\n') && !meta))) return;
      }

      // Tab from the search box moves into the selected result's own actions.
      if (e.key === 'Tab' && !e.shiftKey && !meta && e.target === inputRef.current) {
        e.preventDefault();
        if (currentRow) toggleActions();
        return;
      }

      // ⌘P pin/unpin favorite
      if (meta && !e.shiftKey && e.key.toLowerCase() === 'p' && currentRow) {
        if (currentRow.kind === 'app') {
          e.preventDefault();
          runTask(() => handleToggleFavorite(currentRow.app.id, 'app', currentRow.app.name));
          return;
        }
        if (currentRow.kind === 'command') {
          e.preventDefault();
          runTask(() => handleToggleFavorite(currentRow.cmd.id, 'command', currentRow.cmd.title));
          return;
        }
      }

      // ⌘⇧F reveal in Finder
      if (meta && e.shiftKey && e.key.toLowerCase() === 'f' && currentRow) {
        if (currentRow.kind === 'app') {
          e.preventDefault();
          runTask(() => openSpotlightFile(currentRow.app.path, { reveal: true }));
          return;
        }
        if (currentRow.kind === 'file') {
          e.preventDefault();
          runTask(() => openSpotlightFile(currentRow.file.path, { reveal: true }));
          return;
        }
        if (currentRow.kind === 'capture') {
          e.preventDefault();
          runTask(async () => {
            await hideSpotlight();
            await revealInFinder(currentRow.rec.id);
          });
          return;
        }
      }

      if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
        e.preventDefault();
        setSelected((s) => (rows.length ? (s + 1) % rows.length : 0));
        return;
      }
      if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
        e.preventDefault();
        setSelected((s) => (rows.length ? (s - 1 + rows.length) % rows.length : 0));
        return;
      }
      if (e.key === 'Enter' && !composing) {
        e.preventDefault();
        if (currentRow) {
          runTask(() => executeRow(currentRow, { paste: meta }));
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        if (openMode === 'note') {
          // Words someone wrote are never thrown away by Esc: they wait for the next quick note.
          runTask(hideSpotlight);
        } else if (query) {
          setQuery('');
          setSelected(0);
        } else {
          runTask(hideSpotlight);
        }
      }
    },
    [
      ask,
      asking,
      listeningTo,
      pasted,
      talk,
      actionsOpen,
      actionsSel,
      currentRow,
      executeRow,
      filteredActions,
      focusSearch,
      handleToggleFavorite,
      openMode,
      query,
      rows.length,
      runTask,
      toggleActions,
    ],
  );

  const leaveActivity = () => { setVoicePrompt(undefined); setActivity(null); focusSearch(); };
  const openActivity = (next: Activity) => {
    setActionsOpen(false);
    if (!workText && (next === 'Ask' || next === 'Act' || next === 'Capture')) setWorkText(withPaste(query, pasted));
    setVoicePrompt(undefined);
    setActivity(next);
  };
  const barLabel = openMode === 'note' ? 'Write a note' : asking ? 'Ask Eavesy' : 'Search your captures, apps and files, or ask Eavesy';
  const barHint = openMode === 'note' ? 'Write a note' : listeningTo ? 'Listening…' : asking ? 'Ask something else' : 'Search or ask Eavesy';

  /* ---- Render ------------------------------------------------------------ */
  return (
    <div
      className={cn(
        'launcher-scope fixed inset-0 flex',
        desktop ? 'items-stretch justify-stretch' : 'items-center justify-center',
      )}
      data-desktop={desktop ? 'true' : 'false'}
    >
      {!desktop && <div className="launcher-scrim absolute inset-0" />}
      <div
        className={cn(
          'spotlight-panel relative z-10 flex flex-col overflow-hidden border border-[var(--sp-border)] outline-none',
          desktop
            ? 'h-full w-full rounded-[22px]'
            : 'h-[min(480px,90vh)] w-[min(92vw,750px)] rounded-[22px] shadow-2xl',
        )}
        onKeyDown={activity ? undefined : onKeyDown}
      >
        {activity && !openMode ? <>
          <ActivityHead activity={activity} back={leaveActivity} />
          <ActivityPanel key={voicePrompt?.exclude ?? activity} voicePrompt={voicePrompt} activity={activity} initial={query} draft={workText} setDraft={setWorkText} ask={ask} back={leaveActivity} />
        </> : <>
        {/* Top Search Bar */}
        <header
          data-tauri-drag-region
          className={cn(
            'flex shrink-0 gap-3 border-b border-[var(--sp-border-subtle)] pl-[18px] pr-3',
            openMode === 'note' ? 'min-h-[58px] items-start py-[17px]' : 'h-[58px] items-center',
          )}
        >
          {asking ? (
            <button type="button" className="sp-icon -ml-1.5" aria-label="Back to search" title="Back to search" onClick={backToSearch}>
              <ArrowLeft size={18} />
            </button>
          ) : (
            <span data-tauri-drag-region className="grid h-6 w-6 shrink-0 place-items-center text-muted-foreground" aria-hidden="true">
              {openMode === 'note' ? <StickyNote size={18} strokeWidth={2} /> : <Search size={18} strokeWidth={2} />}
            </span>
          )}
          <label htmlFor={inputId} className="sr-only">
            {barLabel}
          </label>
          {openMode === 'note' ? (
          <textarea
            id={inputId}
            ref={inputRef as React.RefObject<HTMLTextAreaElement>}
            rows={1}
            aria-multiline="true"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={currentRow ? `sp-opt-${selected}` : undefined}
            aria-autocomplete="list"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
            placeholder="Write a note"
            onPaste={(e) => {
              const images = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'));
              // A note copied from a spreadsheet or a document brings a picture of itself along: the note wins.
              // Beside a picture, one short line is its name or its link, so the picture is what is kept.
              const text = e.clipboardData.getData('text/plain');
              if (wordsOverFiles(text, e.clipboardData.files)) {
                e.preventDefault();
                // The note keeps its own line breaks: this field shows them.
                const field = e.currentTarget;
                const { selectionStart, selectionEnd } = field;
                const before = query.slice(0, selectionStart ?? query.length) + text.trim();
                setQuery(before + query.slice(selectionEnd ?? query.length));
                setSelected(0);
                // The caret stays at the end of what was pasted, not at the end of the note.
                requestAnimationFrame(() => field.setSelectionRange(before.length, before.length));
                return;
              }
              if (!desktop || images.length === 0) return;
              e.preventDefault();
              runTask(async () => {
                for (const image of images) await saveImage(image);
                flash(images.length === 1 ? 'Saved image' : `Saved ${images.length} images`);
              }, 'Couldn’t save that image');
            }}
            spellCheck
            autoComplete="off"
            // macOS offers a capital for a first word in a bubble, and that takes the first Esc.
            autoCapitalize="off"
            className="min-w-0 flex-1 resize-none bg-transparent text-[16px] font-normal leading-6 tracking-[-0.01em] text-foreground caret-[var(--ev-coat)] outline-none placeholder:text-muted-foreground/75"
          />
          ) : (
          <input
            {...AS_TYPED}
            id={inputId}
            ref={inputRef as React.RefObject<HTMLInputElement>}
            type="text"
            {...(asking ? {} : {
              role: 'combobox',
              'aria-expanded': true,
              'aria-controls': listboxId,
              'aria-activedescendant': currentRow ? `sp-opt-${selected}` : undefined,
              'aria-autocomplete': 'list' as const,
            })}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
            placeholder={barHint}
            onPaste={(e) => {
              const images = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'));
              // A note copied from a spreadsheet or a document brings a picture of itself along: the note wins.
              // Beside a picture, one short line is its name or its link, so the picture is what is kept.
              const text = e.clipboardData.getData('text/plain');
              if (wordsOverFiles(text, e.clipboardData.files)) {
                e.preventDefault();
                const note = pastedNote(text);
                const { selectionStart, selectionEnd } = e.currentTarget;
                setPasted(note);
                setQuery(query.slice(0, selectionStart ?? query.length) + note.flat + query.slice(selectionEnd ?? query.length));
                setSelected(0);
                return;
              }
              if (!desktop || images.length === 0) return;
              e.preventDefault();
              runTask(async () => {
                for (const image of images) await saveImage(image);
                flash(images.length === 1 ? 'Saved image' : `Saved ${images.length} images`);
              }, 'Couldn’t save that image');
            }}
            autoComplete="off"
            className="h-full min-w-0 flex-1 bg-transparent text-[17px] font-normal tracking-[-0.01em] text-foreground caret-[var(--ev-coat)] outline-none placeholder:text-muted-foreground/75"
          />
          )}
          {openMode === 'note' && query.trim() && currentRow && (
            // The one place that always says what saves: the key changes with the note, the button doesn't.
            <button
              type="button"
              onClick={() => runTask(() => executeRow(currentRow))}
              title={query.includes('\n') ? 'Save note (⌘Return). Return starts a new line.' : 'Save note (Return). Shift-Return starts a new line.'}
              className="flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-[var(--sp-chip-bg)] px-2 text-xs font-semibold text-foreground transition-colors hover:bg-[var(--sp-row-hover)]"
            >
              Save
              <kbd className="font-sans text-[11px] font-medium text-muted-foreground">{query.includes('\n') ? '⌘↵' : '↵'}</kbd>
            </button>
          )}
          {query && !asking && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setSelected(0);
                focusSearch();
              }}
              aria-label={openMode === 'note' ? 'Clear note' : 'Clear search'}
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-[var(--sp-row-hover)] hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          {openMode !== 'note' && desktop && (asking && query.trim() && !listeningTo ? (
            <button type="button" className="ag-round" title="Ask (return)" aria-label="Ask" disabled={conversation.thread.busy} onClick={() => ask(withPaste(query, pasted))}>
              <ArrowUp size={18} strokeWidth={2.2} />
            </button>
          ) : (
            <button type="button" className="ag-round" data-listening={!!listeningTo || undefined} title={listeningTo ? 'Done talking' : 'Talk to Eavesy'} aria-label={listeningTo ? 'Done talking' : 'Talk to Eavesy'} disabled={conversation.thread.busy || (!!live && !listeningTo)} onClick={talk}>
              <Mic size={17} strokeWidth={2} />
            </button>
          ))}
        </header>

        {savedNote !== null && (
          <div role="status" aria-live="polite" className="mx-2 mt-1.5 flex items-center gap-2.5 rounded-lg bg-[var(--ev-leaf-soft)] px-3 py-2">
            <StickyNote className="h-4 w-4 shrink-0 text-[var(--ev-leaf)]" />
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-semibold text-foreground">Note saved</span>
              <span className="block truncate text-xs text-muted-foreground">{savedNote.text.trim().split('\n')[0]}</span>
            </span>
            <button
              type="button"
              onClick={() =>
                runTask(async () => {
                  const { id } = savedNote;
                  setSavedNote(null);
                  await hideSpotlight();
                  // The panel opens on this note, selected and open to read or edit.
                  if (id) await showCapture(id);
                  else await showLauncher();
                })
              }
              className="shrink-0 rounded-md px-2 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-[var(--sp-row-hover)]"
            >
              Open note
            </button>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => setSavedNote(null)}
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-[var(--sp-row-hover)] hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {asking ? (
          <SpotlightAnswer {...conversation} listeningTo={listeningTo} writing={writing} flash={flash} opened={opened} />
        ) : (
        <main
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label="Search results"
          className="launcher-list min-h-0 flex-1 overflow-y-auto px-2 pb-2 pt-1.5"
        >
          {rows.length === 0 && (
            <div className="flex h-full flex-col items-center justify-center gap-2 py-12 text-center text-sm text-muted-foreground">
              {openMode === 'note' ? <StickyNote className="h-6 w-6 opacity-40" /> : <Search className="h-6 w-6 opacity-40" />}
              <p>{openMode === 'note' ? 'Return saves the note. Shift-Return starts a new line.' : filesLoading ? 'Searching…' : `No matches for “${query}”`}</p>
            </div>
          )}

          {rows.map((row, idx) => {
            const prevSection = idx > 0 ? rows[idx - 1].section : null;
            const showHeader = row.section !== prevSection;
            const isSelected = idx === selected;

            return (
              <div key={`${row.section}:${row.id}`}>
                {showHeader && (
                  <div className="flex items-center justify-between px-2.5 pb-1 pt-2.5 first:pt-1.5">
                    <span className="text-[11px] font-semibold text-[var(--ev-ink-3)]" style={{ font: 'var(--ev-t-small)' }}>
                      {openMode === 'note' ? 'Quick note' : SECTION_TITLES[row.section]}
                    </span>
                    {openMode === 'note' && (
                      <span className="text-[10px] text-muted-foreground/70">
                        {query.includes('\n') ? '⌘↵ saves · ↵ adds a line' : '↵ saves · ⇧↵ adds a line · ⌘↵ always saves'}
                      </span>
                    )}
                    {row.section === 'files' && filesLoading && (
                      <span className="text-[10px] text-muted-foreground/70">Searching…</span>
                    )}
                  </div>
                )}

                {row.kind === 'calc' ? (
                  <button
                    id={`sp-opt-${idx}`}
                    role="option"
                    aria-selected={isSelected}
                    type="button"
                    tabIndex={-1}
                    data-row-idx={idx}
                    onMouseEnter={() => setSelected(idx)}
                    onClick={() => runTask(() => executeRow(row))}
                    className={cn(
                      'mb-1 grid w-full grid-cols-[1fr_auto_1fr] items-center gap-4 rounded-xl border px-4 py-3.5 text-left transition-colors',
                      isSelected
                        ? 'border-[var(--sp-chip-border)] bg-[var(--sp-row-active)]'
                        : 'border-[var(--sp-border-subtle)] bg-[var(--sp-chip-bg)] hover:bg-[var(--sp-row-hover)]',
                    )}
                  >
                    <div className="flex min-w-0 flex-col items-center justify-center text-center">
                      <span className="max-w-full truncate font-mono text-[15px] text-muted-foreground">
                        {row.calc.expression}
                      </span>
                      <span className="mt-1 rounded bg-[var(--sp-chip-bg)] px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        Expression
                      </span>
                    </div>
                    <Calculator className="h-4 w-4 text-muted-foreground/60" aria-hidden="true" />
                    <div className="flex min-w-0 flex-col items-center justify-center text-center">
                      <span className="max-w-full truncate font-mono text-[24px] font-semibold tabular-nums text-foreground">
                        {row.calc.formatted}
                      </span>
                      <span className="mt-1 rounded bg-[var(--sp-chip-bg)] px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                        Answer · ↵ Copy
                      </span>
                    </div>
                  </button>
                ) : (
                  <SpotlightItemRow
                    id={`sp-opt-${idx}`}
                    idx={idx}
                    row={row}
                    active={isSelected}
                    now={now}
                    isFavorite={
                      row.kind === 'app'
                        ? favoriteSet.has(row.app.id)
                        : row.kind === 'command'
                          ? favoriteSet.has(row.cmd.id)
                          : false
                    }
                    onHover={() => setSelected(idx)}
                    onSelect={() => runTask(() => executeRow(row))}
                  />
                )}
              </div>
            );
          })}
        </main>
        )}

        {/* Footer: settings and status on the left; the selected result's keys on the right */}
        <footer className="flex h-10 shrink-0 items-center justify-between gap-3 border-t border-[var(--sp-border-subtle)] bg-[var(--sp-footer-bg)] px-2.5 text-[12px]">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() =>
                runTask(async () => {
                  await hideSpotlight();
                  await openSettingsWindow('shortcuts');
                })
              }
              title="Settings (⌘,)"
              aria-label="Open Eavesy settings"
              className="grid h-7 w-7 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-[var(--sp-row-hover)] hover:text-foreground"
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
            {desktop && !openMode && !asking && <ActivityMenu choose={openActivity} />}
            {toast && (
              <span role="status" aria-live="polite" className="truncate font-medium text-[var(--ev-leaf)]">
                {toast}
              </span>
            )}
          </div>

          {asking ? (
            <button type="button" className="shrink-0 rounded-md px-2 py-1 font-medium text-foreground transition-colors hover:bg-[var(--sp-row-hover)]" onClick={() => runTask(async () => { await hideSpotlight(); await openConversation(); })}>
              Whole conversation
            </button>
          ) : (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={!currentRow}
              onClick={() => currentRow && runTask(() => executeRow(currentRow))}
              className="flex items-center gap-1.5 rounded-md px-2 py-1 font-medium text-foreground transition-colors hover:bg-[var(--sp-row-hover)] disabled:opacity-40"
            >
              <span>{primaryActionLabel(currentRow)}</span>
              <kbd className="sp-kbd">{openMode === 'note' && query.includes('\n') ? '⌘↵' : '↵'}</kbd>
            </button>
            <span className="h-3.5 w-px bg-[var(--sp-border)]" aria-hidden="true" />
            <button
              type="button"
              disabled={!currentRow}
              onClick={toggleActions}
              aria-expanded={actionsOpen}
              className={cn(
                'flex items-center gap-1.5 rounded-md px-2 py-1 text-muted-foreground transition-colors hover:bg-[var(--sp-row-hover)] hover:text-foreground disabled:opacity-40',
                actionsOpen && 'bg-[var(--sp-row-active)] text-foreground',
              )}
            >
              <span>Actions</span>
              <kbd className="sp-kbd" title="Tab or ⌘K">Tab</kbd>
            </button>
          </div>
          )}
        </footer>

        {/* ⌘K Actions Popover Menu */}
        {actionsOpen && (
          <>
            <div
              className="fixed inset-0 z-30"
              onClick={() => {
                setActionsOpen(false);
                focusSearch();
              }}
            />
            <div
              role="dialog"
              aria-label="Item actions"
              className="spotlight-actions-menu absolute bottom-12 right-3 z-40 w-72 overflow-hidden rounded-xl border border-[var(--sp-chip-border)] bg-[var(--sp-popover-bg)] shadow-2xl backdrop-blur-xl"
            >
              <div className="launcher-actions max-h-64 overflow-y-auto p-1.5">
                {filteredActions.length === 0 ? (
                  <p className="px-2.5 py-3 text-xs text-muted-foreground">No matching actions</p>
                ) : (
                  filteredActions.map((act, i) => (
                    <button
                      key={act.id}
                      type="button"
                      onMouseEnter={() => setActionsSel(i)}
                      onClick={() => runTask(act.run)}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors',
                        i === actionsSel ? 'bg-[var(--sp-row-active)]' : '',
                        act.destructive ? 'text-[var(--ev-warn-ink)]' : 'text-foreground',
                      )}
                    >
                      <span className={act.destructive ? 'text-[var(--ev-warn-ink)]' : 'text-muted-foreground'}>
                        {act.icon}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{act.label}</span>
                      {act.shortcut && (
                        <kbd className="font-mono text-[11px] text-muted-foreground">
                          {act.shortcut}
                        </kbd>
                      )}
                    </button>
                  ))
                )}
              </div>
              <div className="border-t border-[var(--sp-border-subtle)] px-2.5 py-1.5">
                <input
                  {...AS_TYPED}
                  ref={actionsInputRef}
                  type="text"
                  value={actionsQuery}
                  onChange={(e) => {
                    setActionsQuery(e.target.value);
                    setActionsSel(0);
                  }}
                  placeholder="Search for actions…"
                  aria-label="Filter actions"
                  className="w-full bg-transparent text-[12px] text-foreground outline-none placeholder:text-muted-foreground/75"
                />
              </div>
            </div>
          </>
        )}
        </>}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Individual Result Row                                                      */
/* -------------------------------------------------------------------------- */

function SpotlightItemRow({
  id,
  idx,
  row,
  active,
  now,
  isFavorite,
  onHover,
  onSelect,
}: {
  id: string;
  idx: number;
  row: Exclude<SpotlightRow, { kind: 'calc' }>;
  active: boolean;
  now: number;
  isFavorite: boolean;
  onHover: () => void;
  onSelect: () => void;
}) {
  let icon: ReactNode;
  let title: string;
  let subtitle: string | null = null;
  let kindLabel: string;
  let indices: number[] = [];

  switch (row.kind) {
    case 'live': {
      icon = (
        <span className="grid h-6 w-6 place-items-center rounded-full bg-[var(--ev-rec-soft)]">
          <span className="h-2 w-2 animate-pulse rounded-full bg-[var(--ev-rec)]" aria-hidden="true" />
        </span>
      );
      title = liveTitle(row.status);
      const elapsed = row.status.startedAtMs ? Math.max(0, now - row.status.startedAtMs) : 0;
      subtitle = row.status.startedAtMs ? formatDuration(elapsed) : null;
      kindLabel = '↵ Stop';
      break;
    }
    case 'ask': {
      icon = (
        <span className="grid h-6 w-6 place-items-center rounded-[6px] bg-[var(--sp-chip-bg)]">
          {row.mode === 'ask' ? <Sparkles className="h-4 w-4 text-[var(--ev-ink)]" /> : <StickyNote className="h-4 w-4 text-[var(--ev-ink-2)]" />}
        </span>
      );
      title = row.mode === 'ask' ? 'Ask Eavesy' : 'Save as note';
      subtitle = `“${row.text}”`;
      kindLabel = row.mode === 'ask' ? 'Assistant' : 'Note';
      break;
    }
    case 'app': {
      const iconSrc = fileIconUrl(row.app.iconPath);
      icon = iconSrc ? (
        <img
          src={iconSrc}
          alt=""
          width={24}
          height={24}
          draggable={false}
          className="h-6 w-6 rounded-[6px] object-contain"
        />
      ) : (
        <span className="grid h-6 w-6 place-items-center rounded-[6px] bg-[var(--sp-chip-bg)] text-muted-foreground">
          <AppWindow className="h-4 w-4" />
        </span>
      );
      title = row.app.name;
      // Says what Return will do: switch to an open app, or start one.
      subtitle = row.app.isActive ? 'In front' : row.app.isRunning ? 'Running' : null;
      kindLabel = 'Application';
      indices = row.indices;
      break;
    }
    case 'file': {
      icon = (
        <span className="grid h-6 w-6 place-items-center rounded-[6px] bg-[var(--sp-chip-bg)]">
          {fileIcon(row.file)}
        </span>
      );
      title = row.file.name;
      subtitle = [row.file.parentDisplay, formatBytes(row.file.sizeBytes)]
        .filter(Boolean)
        .join(' · ');
      kindLabel = row.file.kindLabel;
      indices = row.indices;
      break;
    }
    case 'capture': {
      icon = (
        <span className="grid h-6 w-6 place-items-center rounded-[6px] bg-[var(--sp-chip-bg)]">
          {captureIcon(row.rec)}
        </span>
      );
      title = row.rec.title;
      const excerpt = plainTranscript(row.rec.summary ?? row.rec.transcript ?? '').slice(0, 80);
      subtitle = excerpt || `${formatDuration(row.rec.durationSec * 1000)} · ${formatRelative(row.rec.startedAt)}`;
      kindLabel = 'Capture';
      indices = row.indices;
      break;
    }
    case 'command': {
      icon = (
        <span className="grid h-6 w-6 place-items-center rounded-[6px] bg-[var(--sp-chip-bg)]">
          {row.cmd.icon}
        </span>
      );
      title = row.cmd.title;
      subtitle = row.cmd.subtitle;
      kindLabel = row.cmd.kindLabel;
      indices = row.indices;
      break;
    }
    case 'web': {
      icon = (
        <span className="grid h-6 w-6 place-items-center rounded-[6px] bg-[var(--sp-chip-bg)] text-[var(--ev-ink-2)]">
          <Globe className="h-4 w-4" />
        </span>
      );
      title = row.title;
      subtitle = row.subtitle;
      kindLabel = 'Web';
      break;
    }
  }

  return (
    <button
      id={id}
      role="option"
      aria-selected={active}
      type="button"
      tabIndex={-1}
      data-row-idx={idx}
      onMouseMove={onHover}
      onClick={onSelect}
      className={cn(
        'group flex h-[42px] w-full items-center gap-3 rounded-[9px] px-2.5 text-left transition-colors',
        active
          ? 'bg-[var(--sp-row-active)] text-foreground'
          : 'text-foreground/90 hover:bg-[var(--sp-row-hover)]',
      )}
    >
      <span className="relative flex h-7 w-7 shrink-0 items-center justify-center">
        {icon}
      </span>

      {/* Title + optional quiet subtitle */}
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="truncate text-[14px] font-medium leading-tight">
          <HighlightedText text={title} indices={indices} />
        </span>
        {subtitle && (
          <span className="min-w-0 truncate text-[12px] text-muted-foreground/75">
            {subtitle}
          </span>
        )}
      </span>

      {/* Right-hand kind label and Favorite pin */}
      <span className="flex shrink-0 items-center gap-2">
        {isFavorite && row.section !== 'favorites' && (
          <Pin className="h-3 w-3 text-muted-foreground/60" aria-label="Pinned favorite" />
        )}
        <span className="text-[12px] text-muted-foreground/75">{kindLabel}</span>
      </span>
    </button>
  );
}
