'use client';
import { MiniPlayer, NoteReader } from './note-reader';
import { Playback } from './playback';
import { localTitle } from './note-model';
import { LanguagePicker } from '@/components/translation/language-picker';
import { useInlineTranslation } from '@/lib/translation/use-inline-translation';
import { CorrectionEditor } from '@/components/dictionary/correction-editor';

import {
  ArrowUpRight,
  BookOpen,
  AudioLines,
  Camera,
  ChevronDown,
  Clapperboard,
  ClipboardList,
  Copy,
  ClipboardPaste,
  FolderDown,
  FolderOpen,
  Images,
  MessageCircleQuestion,
  MessageSquareText,
  Image as ImageIcon,
  MoreHorizontal,
  MousePointerClick,
  Pause, Pin, Star,
  Pencil,
  PenLine,
  Play,
  ScanText,
  Search,
  StickyNote,
  Trash2,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  captureMediaUrl, markRecording, saveNoteEdit,
  captureThumbnailUrl,
  contextPending,
  copyCaptureMedia,
  copyText,
  pasteToFrontmost,
  deleteCapture,
  errMsg,
  fetchAgentTranscript,
  openMeeting,
  recordingMoments,
  revealInFinder,
  showClipboard,
  type RecordingMoment,
} from '@/lib/desktop/bridge';
import { loadRecordingDetails } from '@/lib/launcher/data';
import { fillPrompt, matchPrompts, promptsOnly, type SavedPrompt } from '@/lib/prompts';
import { hasAttachedTranscript } from '@/lib/transcription/attached-transcript';
import { FOR_AGENTS_HINT, toneChoices, type Tone } from '@/lib/transcription/dictation-style';
import { MAX_RESTYLE_CHARS, requestRestyle } from '@/lib/transcription/restyle-client';
import { useHistoryPage } from './use-history-page';
import { ItemFlags } from './item-flags';
import { useAgentFeedback } from './use-agent-feedback';
import { feedbackTargetIds, type AgentFeedback } from '@/lib/agent-feedback';
import type { Recording } from '@/lib/launcher/types';
import type { AskCapture } from './eavesy-model';
import {
  askLabel,
  briefCounts,
  clock,
  dayLabel,
  FILTERS,
  filterOf,
  filterShowing,
  groupByDay,
  highlightParts,
  historyView,
  hitOnlyInTranscript,
  matchesEveryWord,
  kindLabel,
  meetingBrief,
  meetingTitle,
  noteTitle,
  plainTranscript,
  SEARCH_SCOPE,
  searchStatus,
  updatedLabel,
  timeOfDay,
  type HistoryFilter,
  type MeetingBrief,
} from './history-model';
import { wordsOverFiles } from './pasted-note';
import { FN } from './shortcut-keys';
import type { Flash, RunTask } from './types';
import { Bubble, Button, Chip, IconButton, Kbd, Mascot, Menu } from './ui';
import { AS_TYPED } from '@/lib/as-typed';

/** Attach a capture to the next question (or take it off): `load` reads its whole text. */
export type AskAbout = (id: string, load: () => Promise<AskCapture>) => void;
const NO_IDS: ReadonlySet<string> = new Set();
/** Why a note says "Not synced": the server refused its latest edit for good. */
const UNSYNCED_HINT =
  'Eavesy did not save this edit: the note may have been deleted elsewhere, or it is too large. The text is kept on this Mac only.';

const ICON: Record<Recording['source'], LucideIcon> = {
  mic: AudioLines,
  dictation: AudioLines,
  both: Users,
  system: Users,
  screen: Clapperboard,
  screenshot: Camera,
  context_snapshot: ScanText,
  image: ImageIcon,
  note: StickyNote,
  upload: AudioLines,
};

function kindOf(rec: Recording): { label: string; icon: LucideIcon } {
  const icon = rec.source === 'upload' && rec.hasVideo ? Clapperboard : ICON[rec.source] ?? AudioLines;
  return { label: kindLabel(rec), icon };
}

function useMediaUrl(id: string, small = false) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void (small ? captureThumbnailUrl : captureMediaUrl)(id)
      .then((value) => { if (!cancelled) setUrl(value); })
      .catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [id, small]);
  return { url, error };
}

/** The full image over the panel. Esc, the close button or a click outside the image closes it. */
function ImageViewer({ url, label, host, onClose }: { url: string; label: string; host: Element; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      opener?.focus();
    };
  }, []);
  return createPortal(
    <div className="ev-viewer" role="dialog" aria-modal="true" aria-label={label} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <img src={url} alt={label} />
      <IconButton ref={closeRef} className="ev-viewer-close" label="Close" icon={X} onClick={onClose} />
    </div>,
    host,
  );
}

/** The full picture, with the list's small one in its place until it loads. */
function ScreenshotViewer({ id, small, label, host, onClose }: { id: string; small: string; label: string; host: Element; onClose: () => void }) {
  const { url } = useMediaUrl(id);
  return <ImageViewer url={url ?? small} label={label} host={host} onClose={onClose} />;
}

function Thumb({ id, video, durationSec, label, compact = false }: { id: string; video: boolean; durationSec: number; label: string; compact?: boolean }) {
  const { url, error } = useMediaUrl(id, !video);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [viewerHost, setViewerHost] = useState<Element | null>(null);
  // The frame keeps its loading height until the image has decoded, so the row resizes once.
  const [decoded, setDecoded] = useState(false);
  if (error) return <p className="ev-sub">Preview unavailable. The file may have been moved.</p>;
  if (!url) return <div className="ev-thumb" data-kind={video ? undefined : 'image'} data-compact={compact || undefined} data-loading="true" />;
  if (!video) return (
    <>
      <button
        type="button"
        className="ev-thumb"
        data-kind="image"
        data-compact={compact || undefined}
        data-loading={!decoded}
        aria-label={`View ${label.toLowerCase()}`}
        title="Click to view"
        onClick={(e) => setViewerHost(e.currentTarget.closest('.ev-panel') ?? document.body)}
      >
        <img src={url} alt={label} loading="lazy" decoding="async" onLoad={() => setDecoded(true)} onError={() => setDecoded(true)} />
      </button>
      {viewerHost && <ScreenshotViewer id={id} small={url} label={label} host={viewerHost} onClose={() => setViewerHost(null)} />}
    </>
  );
  return (
    <div className="ev-thumb">
      <video
        ref={videoRef}
        src={url}
        preload="metadata"
        aria-label="Screen recording. Click to play."
        onClick={() => { const el = videoRef.current; if (el) void (el.paused ? el.play() : el.pause()); }}
      />
      {durationSec > 0 && <span className="ev-badge">{clock(durationSec)}</span>}
    </div>
  );
}

/**
 * The case file for a screen recording: what was tagged and clicked, each
 * with its close-up and what was said at the time. Tags lead; clicks fold away.
 */
function Evidence({ id, revision }: { id: string; revision?: number }) {
  const [moments, setMoments] = useState<RecordingMoment[]>([]);
  const [all, setAll] = useState(false);
  const [viewer, setViewer] = useState<{ url: string; label: string; host: Element } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void recordingMoments(id).then((value) => { if (!cancelled) setMoments(value); }).catch(() => {});
    return () => { cancelled = true; };
  }, [id, revision]);
  if (moments.length === 0) return null;
  const tags = moments.filter((moment) => moment.mark != null);
  const clicks = moments.length - tags.length;
  const shown = all ? moments : (tags.length > 0 ? tags : moments).slice(0, 3);
  const counts = [tags.length > 0 && `${tags.length} tagged`, clicks > 0 && `${clicks} ${clicks === 1 ? 'click' : 'clicks'}`].filter(Boolean).join(' · ');
  return (
    <section className="ev-evidence" aria-label="Evidence">
      <header className="ev-evidence-head"><span>Evidence</span><span>{counts}</span></header>
      <ol>
        {shown.map((moment) => {
          const what = moment.kind === 'area' ? 'An area' : moment.what ?? (moment.kind === 'click' ? 'A click' : 'An element');
          const label = `${moment.mark != null ? `Tag ${moment.mark}` : 'Click'} at ${clock(Math.floor(moment.timestampMs / 1000))}: ${what}`;
          return (
            <li key={moment.number} className="ev-moment">
              {moment.crop
                ? <button type="button" className="ev-moment-crop" aria-label={`View close-up. ${label}`} onClick={(e) => setViewer({ url: moment.crop!, label, host: e.currentTarget.closest('.ev-panel') ?? document.body })}><img src={moment.crop} alt="" /></button>
                : <span className="ev-moment-crop" data-empty="true" aria-hidden />}
              <div className="ev-moment-text">
                <div className="ev-moment-head">
                  <span className="ev-moment-time">{clock(Math.floor(moment.timestampMs / 1000))}</span>
                  {moment.mark != null
                    ? <span className="ev-moment-tag" aria-label={`Tag ${moment.mark}`}>{moment.mark}</span>
                    : <MousePointerClick size={12} strokeWidth={2} aria-label="Click" />}
                  <span className="ev-moment-what">{what}</span>
                </div>
                {moment.narration
                  ? <p className="ev-moment-said">“{moment.narration}”</p>
                  : moment.where && <p className="ev-moment-said" data-muted="true" title={moment.url ?? undefined}>{moment.where}</p>}
              </div>
            </li>
          );
        })}
      </ol>
      {shown.length < moments.length || all
        ? <button type="button" className="ev-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Fewer' : `All ${moments.length}`}</button>
        : null}
      {viewer && <ImageViewer url={viewer.url} label={viewer.label} host={viewer.host} onClose={() => setViewer(null)} />}
    </section>
  );
}

function Highlighted({ text, query }: { text: string; query: string }) {
  return (
    <>
      {highlightParts(text, query).map((part, i) =>
        part.hit ? <mark key={i} className="ev-hl">{part.text}</mark> : part.text,
      )}
    </>
  );
}

function Body({ text, query, muted, expanded, onToggleExpand, onExpand }: {
  text: string;
  query: string;
  muted?: boolean;
  expanded?: boolean;
  onToggleExpand?: (next: boolean) => void;
  onExpand?: () => Promise<void>;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = expanded ?? localOpen;
  const setOpen = (next: boolean) => {
    setLocalOpen(next);
    onToggleExpand?.(next);
  };
  const long = text.length > 220 || text.split('\n').length > 3;
  return (
    <>
      <div className={`ev-body${long && !open ? ' ev-clamp' : ''}`} dir="auto" data-muted={muted}>
        <Highlighted text={text} query={query} />
      </div>
      {long && (
        <button type="button" className="ev-more" aria-expanded={open} onClick={() => {
            if (!open && onExpand) void onExpand().then(() => setOpen(true)).catch(() => {});
            else setOpen(!open);
          }}>
          {open ? 'Less' : 'More'}
        </button>
      )}
    </>
  );
}

/** What a meeting was about: the overview, then its decisions and action items behind one line. */
function Brief({ brief, query, expanded, onToggleExpand }: {
  brief: MeetingBrief;
  query: string;
  expanded?: boolean;
  onToggleExpand?: (next: boolean) => void;
}) {
  // A search hit in the details opens them, until the user says otherwise.
  const hit = matchesEveryWord(query, brief.sections.flatMap((section) => section.items).join(' '));
  const [chosen, setChosen] = useState<boolean | null>(null);
  const shown = chosen ?? (expanded || hit);
  // A new search decides again, so a hit is never left folded away.
  useEffect(() => setChosen(null), [query]);
  return (
    <>
      {brief.overview && <Body text={brief.overview} query={query} expanded={expanded} onToggleExpand={onToggleExpand} />}
      {brief.sections.length > 0 && (
        <>
          {shown && (
            <div className="ev-brief">
              {brief.sections.map((section, index) => (
                <section key={`${index}-${section.heading}`}>
                  <h4>{section.heading}</h4>
                  <ul>
                    {section.items.map((item, at) => <li key={at} dir="auto"><Highlighted text={item} query={query} /></li>)}
                  </ul>
                </section>
              ))}
            </div>
          )}
          <button
            type="button"
            className="ev-more"
            aria-expanded={shown}
            onClick={() => {
              const next = !shown;
              setChosen(next);
              onToggleExpand?.(next);
            }}
          >
            {shown ? 'Hide details' : briefCounts(brief)}
          </button>
        </>
      )}
    </>
  );
}

type Version = { tone: Tone; forAgents: boolean };

const TONES = toneChoices('The words as they were saved.');

/**
 * A capture's words in another tone, or shaped as a prompt for an AI. Each
 * version is made from the saved words, never from another rewrite, and
 * none is saved over them.
 */
function useRewrite(id: string, loadText: () => Promise<string>, resetKey: string) {
  const [shown, setShown] = useState<Version>({ tone: 'original', forAgents: false });
  const [pending, setPending] = useState<Version | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const cache = useRef(new Map<string, string>());
  const requestId = useRef(0);
  const load = useRef(loadText);
  load.current = loadText;

  useEffect(() => {
    const requests = requestId;
    requests.current++;
    cache.current.clear();
    setShown({ tone: 'original', forAgents: false }); setPending(null); setText(null); setError('');
    return () => { requests.current++; };
  }, [resetKey]);

  async function make({ tone, forAgents }: Version): Promise<string> {
    const source = await load.current();
    // Too long for a rewrite, but the cloud keeps a version for agents of any length.
    if (source.length > MAX_RESTYLE_CHARS && forAgents && tone === 'original') {
      const agent = await fetchAgentTranscript(id).catch(() => null);
      if (agent) return agent;
    }
    return await requestRestyle(id, source, tone === 'original' ? 'natural' : tone, forAgents);
  }

  async function select(next: Version) {
    const request = ++requestId.current;
    setError('');
    if (next.tone === 'original' && !next.forAgents) {
      setShown(next); setPending(null); setText(null);
      return;
    }
    const key = `${next.tone}:${next.forAgents}`;
    const cached = cache.current.get(key);
    if (cached !== undefined) { setShown(next); setPending(null); setText(cached); return; }
    setPending(next);
    try {
      const output = await make(next);
      if (request !== requestId.current) return;
      cache.current.set(key, output);
      setShown(next); setText(output);
    } catch (cause) {
      if (request === requestId.current) setError(errMsg(cause, 'Couldn’t rewrite it. Try again'));
    } finally {
      if (request === requestId.current) setPending(null);
    }
  }

  const clearError = useCallback(() => setError(''), []);
  return { version: pending ?? shown, text, busy: pending !== null, error, select, clearError };
}

const NO_FLAGS: readonly AgentFeedback[] = [];
type ResolveFlags = (ids: string[], how: 'dismissed' | 'fixed') => void;

/**
 * One capture in the history. Memoized: a row re-renders only when its own data
 * (kept as the same object across refreshes when unchanged) or the query changes.
 */
const CaptureRow = memo(function CaptureRow({
  player,
  rec,
  query,
  signedIn,
  onSignIn,
  flash,
  runTask,
  attached = false,
  selected = false,
  onSelect,
  expanded = false,
  onToggleExpand,
  onAskAbout,
  flags = NO_FLAGS,
  onResolveFlags,
  menuAsked = false,
  onMenuShown,
}: {
  rec: Recording;
  player: Playback;
  query: string;
  /** Undefined while the account is still being looked up. */
  signedIn: boolean | undefined;
  onSignIn: () => void;
  flash: Flash;
  runTask: RunTask;
  /** This capture goes with the next question in the ask bar. */
  attached?: boolean;
  selected?: boolean;
  onSelect?: (id: string) => void;
  expanded?: boolean;
  onToggleExpand?: (id: string, next: boolean) => void;
  onAskAbout?: AskAbout;
  /** What agents flagged in it over MCP and the user hasn't dealt with. */
  flags?: readonly AgentFeedback[];
  onResolveFlags?: ResolveFlags;
  /** ⌘K asks for this row's actions, once: `onMenuShown` ends the ask, or the menu would come back whenever the row does. */
  menuAsked?: boolean;
  onMenuShown?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuReturn = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!menuAsked) return;
    menuReturn.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMenuOpen(true);
    onMenuShown?.();
  }, [menuAsked, onMenuShown]);
  const [editing, setEditing] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [languageOpen, setLanguageOpen] = useState(false);
  const [rewriting, setRewriting] = useState(false);
  const kind = kindOf(rec);
  const Icon = kind.icon;
  // The complete record, once expanded (or once the tray needed its full length).
  const [detail, setDetail] = useState<Recording | null>(null);
  const [fetchingFull, setFetchingFull] = useState(false);
  const versioned = !!detail && detail.id === rec.id && detail.revision !== undefined && rec.revision !== undefined;
  const current = versioned && detail ? detail : rec;
  // A sync or cloud refine moved the record on while it was expanded: fetch it again,
  // keeping the words on screen meanwhile, instead of snapping back to the preview.
  const behind = versioned && (detail?.revision ?? 0) < (rec.revision ?? 0);
  useEffect(() => {
    if (!behind) return;
    let cancelled = false;
    void loadRecordingDetails(rec)
      .then((next) => { if (!cancelled) setDetail(next); })
      .catch(() => { if (!cancelled) setDetail(null); });
    return () => { cancelled = true; };
  }, [behind, rec]);
  const text = useMemo(() => plainTranscript(current.transcript ?? ''), [current.transcript]);
  const translation = useInlineTranslation(text, async () => plainTranscript((await loadRecordingDetails(rec)).transcript ?? ''), rec.revision);
  const fullText = async () => current.transcriptTruncated ? plainTranscript((await loadRecordingDetails(rec)).transcript ?? '') : text;
  const rewrite = useRewrite(rec.id, fullText, `${rec.revision}:${text}`);
  const expand = async () => {
    try { setDetail(await loadRecordingDetails(rec)); }
    catch (error) { flash(errMsg(error, 'Couldn’t load that capture'), 5000, 'warn'); throw error; }
  };
  const image = rec.source === 'screenshot' || rec.source === 'image';
  const video = !!rec.hasVideo;
  const playable = rec.hasAudio && !video && rec.status !== 'recording';
  const timed = rec.durationSec > 0 && !image && rec.source !== 'note';
  const playing = useSyncExternalStore(player.subscribe, () => {
    const state = player.snapshot();
    return state?.id === rec.id && (state.status === 'playing' || state.status === 'loading');
  }, () => false);
  const spoken = rec.source !== 'note' && !image && rec.source !== 'upload';
  // A note the user wrote is theirs to change, as a spoken one is theirs to correct.
  const written = rec.source === 'note';
  const editable = (spoken || written) && rec.status !== 'processing';
  // A meeting leads with its name and what it was about; the transcript waits behind a click.
  const meeting = filterOf(rec) === 'meetings' && !video;
  const readable = !meeting && !image && !video && !!text;
  const title = meeting ? meetingTitle(current) : readable ? noteTitle(current, text) : null;
  const track = { id: rec.id, duration: playable ? rec.durationSec : 0, title: title || localTitle(text.slice(0, 180)) || kind.label };
  const brief = useMemo(() => (meeting ? meetingBrief(current.summary) : null), [meeting, current.summary]);
  const [transcriptChosen, setTranscriptChosen] = useState<boolean | null>(null);
  useEffect(() => setTranscriptChosen(null), [query]);
  const open = () => runTask(() => openMeeting(rec.id), 'Couldn’t open that meeting');
  const canOpen = meeting && signedIn === true && rec.status !== 'recording';
  const rewritable = !!text && !image && !video;
  const tones = rewritable && signedIn === true && rec.status !== 'processing';
  // Past the limit only For AI works here (from the cloud's agent transcript). A preview's
  // length isn't the real one, so this is decided once the tray has the whole text.
  const tooLong = !current.transcriptTruncated && text.length > MAX_RESTYLE_CHARS;
  const changed = rewrite.text !== null || !!translation.language;
  const shownText = rewrite.text ?? translation.text;
  const trayOpen = rewritable && (rewriting || changed || rewrite.busy || translation.busy || languageOpen);
  // With a brief on show the transcript appears when asked for, when a version of it is being made, or when a search hit is only in it.
  const briefText = brief ? `${title ?? ''} ${brief.overview} ${brief.sections.flatMap((section) => section.items).join(' ')}` : '';
  const showTranscript = !brief || trayOpen || (transcriptChosen ?? hitOnlyInTranscript(query, briefText, text));
  const pickVersion = (next: Version) => {
    if (translation.language) void translation.select(null);
    void rewrite.select(next);
  };
  const pickLanguage = (language: Parameters<typeof translation.select>[0]) => {
    if (rewrite.text !== null || rewrite.busy) void rewrite.select({ tone: 'original', forAgents: false });
    void translation.select(language);
  };
  const toggleTray = () => {
    if (!trayOpen) {
      setRewriting(true);
      if (current.transcriptTruncated && !fetchingFull) {
        setFetchingFull(true);
        void loadRecordingDetails(rec).then(setDetail, () => undefined).finally(() => setFetchingFull(false));
      }
      return;
    }
    setRewriting(false);
    rewrite.clearError();
    translation.clearError();
    if (rewrite.text !== null || rewrite.busy) void rewrite.select({ tone: 'original', forAgents: false });
    if (translation.language || translation.busy) void translation.select(null);
  };

  const copy = () => runTask(async () => {
    if (video && contextPending(rec)) flash('Preparing the recording…', 8000);
    if (image || video) await copyCaptureMedia(rec.id);
    else await copyText(changed ? shownText : plainTranscript((await loadRecordingDetails(rec)).transcript ?? ''));
    flash('Copied');
  }, 'Couldn’t copy that');

  const copyLabel = image ? 'Copy image' : video ? 'Copy' : 'Copy text';

  const toggleSelf = (next: boolean) => onToggleExpand?.(rec.id, next);

  let body: ReactNode;
  if (image) body = null;
  else if (video) body = <>
    <Thumb id={rec.id} video durationSec={rec.durationSec} label={kind.label} />
    <Evidence id={rec.id} revision={rec.revision} />
    {text && <div style={{ marginTop: 6 }}><Body key={translation.language ?? ''} text={translation.text} query={query} expanded={expanded} onToggleExpand={toggleSelf} onExpand={!translation.language && current.transcriptTruncated ? expand : undefined} /></div>}
  </>;
  else if (text) body = <>
    {brief && <Brief brief={brief} query={query} expanded={expanded} onToggleExpand={toggleSelf} />}
    {brief && (
      <button type="button" className="ev-more ev-more-transcript" aria-expanded={showTranscript} disabled={trayOpen} onClick={() => setTranscriptChosen(!showTranscript)}>
        {showTranscript ? 'Hide transcript' : 'Transcript'}
      </button>
    )}
    {showTranscript && <Body
      key={`${translation.language ?? ''}-${rewrite.text === null ? '' : `${rewrite.version.tone}:${rewrite.version.forAgents}`}`}
      text={shownText}
      query={query}
      expanded={!readable && expanded}
      onToggleExpand={toggleSelf}
      muted={rewrite.busy || translation.busy}
      onExpand={!readable && !changed && current.transcriptTruncated ? expand : undefined}
    />}
    {signedIn === true && rec.status === 'processing' && <div className="ev-sub">First pass. Refining in the cloud…</div>}
  </>;
  else if (brief) body = <Brief brief={brief} query={query} expanded={expanded} onToggleExpand={toggleSelf} />;
  else if (signedIn === false && spoken && rec.status !== 'complete') body = (
    <div className="ev-body" data-muted="true">
      Saved on this Mac. <button type="button" className="ev-link" onClick={onSignIn}>Sign in</button> to get a transcript.
    </div>
  );
  else if (rec.status === 'processing') body = <div className="ev-body" data-muted="true">Writing it down…</div>;
  else if (rec.status === 'failed' || rec.status === 'transcript_failed') body = (
    <div className="ev-body" data-tone="warn">Transcription failed. The audio is saved.</div>
  );
  else if (spoken) body = <div className="ev-body" data-muted="true">Didn’t hear any words in this one. The audio is still saved.</div>;
  else body = <div className="ev-body" data-muted="true">Saved on this Mac.</div>;

  const mediaTitle = rec.title && rec.title.trim() && rec.title.trim() !== kind.label ? rec.title.trim() : null;
  // What this row's controls are about, so each one is told apart by name and not only by where it sits.
  const subject = (image ? mediaTitle : track.title === kind.label ? null : track.title) ?? timeOfDay(rec.startedAt);
  const read = () => { onSelect?.(rec.id); toggleSelf(true); };
  const askAbout = () => onAskAbout?.(rec.id, async () => ({ id: rec.id, label: askLabel(rec, Date.now()), text: await fullText() }));
  const askable = !!onAskAbout && !!text;
  const askAction = attached ? 'Don’t ask Eavesy about this' : 'Ask Eavesy about this';
  const copyOff = translation.busy || rewrite.busy || (!image && !video && !text);

  // Shortcuts to the menu's first actions, shown over the row's line while it is in use.
  const quickActions = (
    <div className="ev-actions-inline">
      {changed && <IconButton size={24} label="Paste this version at cursor" icon={ClipboardPaste} disabled={translation.busy || rewrite.busy} onClick={() => runTask(() => pasteToFrontmost(shownText, false), 'Couldn’t paste that')} />}
      {askable && <IconButton size={24} aria-label={`${askAction}: ${subject}`} label={askAction} icon={MessageCircleQuestion} pressed={attached} onClick={askAbout} />}
      {readable && <IconButton size={24} aria-label={`Open: ${subject}`} label="Open" icon={BookOpen} onClick={read} />}
      {canOpen && <IconButton size={24} aria-label={`Open meeting: ${subject}`} label="Open meeting" icon={ArrowUpRight} onClick={open} />}
      <IconButton size={24} aria-label={`${copyLabel}: ${subject}`} label={copyLabel} icon={Copy} disabled={copyOff} onClick={copy} />
      {rewritable && <Button size="sm" variant="ghost" className="ev-rewrite-btn" aria-pressed={trayOpen} aria-label={`Rewrite: ${subject}`} title="Change the tone, shape it for an AI, or translate" onClick={toggleTray}>Rewrite</Button>}
    </div>
  );
  // Always in view, with every action in it: nothing here is only for a pointer that happens to hover.
  const moreMenu = (
    <Menu
      align="end"
      open={menuOpen}
      onOpenChange={setMenuOpen}
      returnFocus={menuReturn}
      trigger={<IconButton ref={moreButton} size={24} className="ev-rh-more" aria-label={`Actions: ${subject}`} label="Actions (⌘K on the picked capture)" icon={MoreHorizontal} />}
      items={[
        ...(readable ? [{ label: 'Open', icon: BookOpen, onSelect: read }] : []),
        ...(canOpen ? [{ label: 'Open meeting', icon: ArrowUpRight, onSelect: open }] : []),
        { label: copyLabel, icon: Copy, disabled: copyOff, onSelect: copy },
        ...(askable ? [{ label: askAction, icon: MessageCircleQuestion, onSelect: askAbout }] : []),
        ...(rewritable ? [{ label: trayOpen ? 'Close rewrite' : 'Rewrite', icon: PenLine, onSelect: toggleTray }] : []),
        'separator',
        { label: rec.favorite ? 'Remove from favorites' : 'Add to favorites', icon: Star,
          onSelect: () => runTask(() => markRecording(rec.id, 'favorite', !rec.favorite), 'Couldn’t update favorites') },
        { label: rec.pinned ? 'Unpin' : 'Pin to top', icon: Pin,
          onSelect: () => runTask(() => markRecording(rec.id, 'pinned', !rec.pinned), 'Couldn’t update pin') },
        ...(text && !changed && editable
          ? [{ label: written ? 'Edit note' : 'Edit transcript', icon: Pencil, onSelect: () => setEditing(true) }]
          : []),
        ...(playable
          ? [{
              label: playing ? 'Pause' : 'Play audio',
              icon: playing ? Pause : Play,
              onSelect: () => void player.toggle(track),
            }]
          : []),
        ...(brief && current.summary
          ? [{ label: 'Copy summary', icon: Copy, onSelect: () => runTask(async () => {
              await copyText((await loadRecordingDetails(rec)).summary?.trim() || current.summary?.trim() || '');
              flash('Copied');
            }, 'Couldn’t copy that') }]
          : []),
        { label: 'Show in Finder', icon: FolderOpen, onSelect: () => runTask(() => revealInFinder(rec.id)) },
        'separator',
        {
          label: 'Move to Trash',
          icon: Trash2,
          tone: 'warn',
          onSelect: () => runTask(async () => {
            await deleteCapture(rec.id);
            if (player.snapshot()?.id === rec.id) player.close();
            flash('Moved to Trash');
          }, 'Couldn’t delete that'),
        },
      ]}
    />
  );
  const rowEnd = (
    <span className="ev-rh-end">
      {quickActions}
      <span className="ev-rh-time" title={rec.updatedAt ? `Made ${dayLabel(rec.startedAt, Date.now())} ${timeOfDay(rec.startedAt)}` : undefined}>{updatedLabel(rec, Date.now()) ?? timeOfDay(rec.startedAt)}</span>
      {moreMenu}
    </span>
  );

  const onCardClick = (e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, summary, input, textarea, [role="menu"], .ev-viewer')) return;
    if (window.getSelection()?.isCollapsed === false) return;
    if (readable) { toggleSelf(true); return; }
    onSelect?.(rec.id);
    if (!image && (text || brief)) {
      if (!expanded && current.transcriptTruncated) {
        void expand().then(() => toggleSelf(true)).catch(() => {});
      } else {
        toggleSelf(!expanded);
      }
    }
  };

  return (
    <article
      className="ev-row"
      data-capture-id={rec.id}
      data-menu={menuOpen || trayOpen || attached || undefined}
      data-attached={attached || undefined}
      data-selected={selected || undefined}
      data-media={image ? 'image' : undefined}
      data-kind={filterOf(rec)}
      aria-label={[kind.label, subject === timeOfDay(rec.startedAt) ? null : subject, timeOfDay(rec.startedAt)].filter(Boolean).join(', ')}
      aria-current={selected || undefined}
      onClick={onCardClick}
    >
      {image ? (
        <div className="ev-row-media">
          <Thumb id={rec.id} video={false} durationSec={0} label={mediaTitle ?? kind.label} compact />
          <div className="ev-row-media-info">
            <header className="ev-rh">
              <span className="ev-rh-tab" aria-hidden><Icon size={12} strokeWidth={2} /></span>
              <span className="ev-rh-kind">{kind.label}</span>
              {rec.pinned && <Pin size={12} aria-label="Pinned" />}
              {rec.favorite && <Star size={12} fill="currentColor" aria-label="Favorite" />}
              {rec.device && <span className="ev-rh-device" title={`Captured on ${rec.device}`}>· {rec.device}</span>}
              {rowEnd}
            </header>
            <div className="ev-row-media-title" dir="auto">{mediaTitle ?? 'Screen capture'}</div>
          </div>
        </div>
      ) : (
        <>
          <header className="ev-rh">
            <span className="ev-rh-tab" aria-hidden><Icon size={12} strokeWidth={2} /></span>
            <span className="ev-rh-kind">{kind.label}</span>
              {rec.pinned && <Pin size={12} aria-label="Pinned" />}
              {rec.favorite && <Star size={12} fill="currentColor" aria-label="Favorite" />}
            {timed && <span>· {clock(rec.durationSec)}</span>}
            {rec.device && <span className="ev-rh-device" title={`Recorded on ${rec.device}`}>· {rec.device}</span>}
            {rec.savedBy && <span className="ev-rh-device" title={`Saved by ${rec.savedBy}`}>· Saved by {rec.savedBy}</span>}
            {rec.unsynced && <span className="ev-rh-unsynced" title={UNSYNCED_HINT}>· Not synced<span className="ev-visually-hidden">. {UNSYNCED_HINT}</span></span>}
            {rowEnd}
          </header>
          {title && (
            <h3 className="ev-row-title" dir="auto">
              {canOpen || readable
                ? <button type="button" title={canOpen ? 'Open this meeting' : 'Open to read'} onClick={canOpen ? open : read}><Highlighted text={title} query={query} /></button>
                : <Highlighted text={title} query={query} />}
            </h3>
          )}
          {body}
        </>
      )}
      {readable && expanded && !editing && (
        <NoteReader key={current.id} rec={current} heading={kind.label} text={shownText} changed={changed}
          player={player} track={track} query={query} onBack={() => toggleSelf(false)}
          editLabel={written ? 'Edit note' : undefined}
          onEdit={!changed && editable ? () => setEditing(true) : undefined} />
      )}
      {onResolveFlags && <ItemFlags items={flags} onDismiss={(ids) => onResolveFlags(ids, 'dismissed')} onFixed={(ids) => onResolveFlags(ids, 'fixed')} />}
      {trayOpen && (
        <div className="ev-tones" role="group" aria-label="Rewrite">
          {tones && <>
            {TONES.map((tone) => (
              <Chip
                key={tone.id}
                title={tooLong && tone.id !== 'original' ? 'Too long to rewrite here' : tone.hint}
                selected={rewrite.version.tone === tone.id && !translation.language}
                disabled={rewrite.busy || fetchingFull || (tooLong && tone.id !== 'original')}
                onClick={() => pickVersion({ tone: tone.id, forAgents: rewrite.version.forAgents })}
              >
                {tone.label}
              </Chip>
            ))}
            <span className="ev-tones-sep" aria-hidden />
            <Chip title={FOR_AGENTS_HINT} selected={rewrite.version.forAgents && !translation.language} disabled={rewrite.busy || fetchingFull} onClick={() => pickVersion({ tone: tooLong ? 'original' : rewrite.version.tone, forAgents: !rewrite.version.forAgents })}>
              For AI
            </Chip>
          </>}
          <LanguagePicker value={translation.language} pending={translation.busy} disabled={fetchingFull} onChange={pickLanguage} onOpenChange={setLanguageOpen} />
          {rewrite.busy
            ? <span className="ev-tones-state" role="status">Rewriting…</span>
            : tones && tooLong ? <span className="ev-tones-state">Too long to rewrite here</span>
            : rewrite.text !== null && hasAttachedTranscript(rewrite.text) && <span className="ev-tones-state" title="Copy and paste include everything that was said, below the rewrite">Rewritten · full transcript attached</span>}
        </div>
      )}
      {trayOpen && rewrite.error && <p role="alert" className="ev-sub" style={{ color: 'var(--ev-warn-ink)' }}>{rewrite.error}</p>}
      {editing && <CorrectionEditor
        id={rec.id}
        original={current.transcript ?? ''}
        loadOriginal={async () => (await loadRecordingDetails(rec)).transcript ?? ''}
        open={editing}
        onOpenChange={setEditing}
        onCloseFocus={() => moreButton.current?.focus()}
        note={written ? text => saveNoteEdit(rec.id, text) : undefined}
        onSaved={transcript => {
          setDetail({ ...current, transcript, transcriptTruncated: false });
          flash(written ? 'Note saved' : 'Corrections saved');
        }}
      />}
      {trayOpen && translation.error && <p role="alert" className="ev-sub" style={{ color: 'var(--ev-warn-ink)' }}>{translation.error}</p>}
    </article>
  );
});

/** How many saved prompts a search shows above the captures. */
const PROMPT_HITS = 5;

/** A saved prompt a search found: paste it where the cursor was, or copy it. */
function PromptRow({ prompt, query, first, onPaste, flash, runTask }: {
  prompt: SavedPrompt;
  query: string;
  first: boolean;
  onPaste: () => void;
  flash: Flash;
  runTask: RunTask;
}) {
  return (
    <article className="ev-row" aria-label={`Prompt, ${prompt.name}`}>
      <header className="ev-rh">
        <MessageSquareText className="ev-rh-icon" size={13} strokeWidth={1.75} aria-hidden />
        <span className="ev-rh-kind">{prompt.name}</span>
        <span>· /{prompt.slug}</span>
        <span className="ev-rh-end">
          <div className="ev-actions-inline">
            <IconButton size={24} label="Paste at cursor" icon={ClipboardPaste} onClick={onPaste} />
            <IconButton size={24} label="Copy text" icon={Copy} onClick={() => runTask(async () => {
              await copyText(fillPrompt(prompt.body));
              flash('Copied');
            }, 'Couldn’t copy that')} />
          </div>
          {first && <span className="ev-rh-time"><Kbd keys="↩" /></span>}
        </span>
      </header>
      <Body text={fillPrompt(prompt.body)} query={promptsOnly(query) ? query.trim().slice(1) : query} />
    </article>
  );
}

/** The row an arrow lands on: from none (-1), the first going down and the last going up. */
const stepRow = (at: number, delta: 1 | -1, count: number) =>
  at === -1 ? (delta > 0 ? 0 : count - 1) : Math.max(0, Math.min(count - 1, at + delta));
const NO_ROWS: Recording[] = [];
/** Kept outside the library, one click away from it. */
const PLACES: { view: 'screenshots' | 'clipboard' | 'downloads'; label: string; title: string; icon: LucideIcon }[] = [
  { view: 'screenshots', label: 'Screenshots', title: 'Every screenshot on this Mac', icon: Images },
  { view: 'clipboard', label: 'Clipboard', title: 'Clipboard history', icon: ClipboardList },
  { view: 'downloads', label: 'Downloads', title: 'Recent downloads', icon: FolderDown },
];
/** Focuses search so typing lands there. It never picks a capture: only the arrows do. */
export function focusSearch(input: HTMLInputElement) {
  input.focus({ preventScroll: true });
}
const NO_COUNTS: Record<HistoryFilter, number> = { all: 0, voice: 0, meetings: 0, screens: 0, notes: 0 };

/**
 * Search, the day-grouped captures and the empty state. Memoized and fed only
 * stable props, so a capture running in the toolbar doesn't re-render it.
 */
export const CaptureHistory = memo(function CaptureHistory({
  refreshRevision,
  openKey,
  searchRequest = null,
  captureRequest = null,
  onCaptureShown,
  onPasteFiles,
  liveId,
  hasLive,
  dictationHotkey,
  signedIn,
  onSignIn,
  flash,
  runTask,
  searchRef,
  scrollRef,
  prompts = null,
  promptsError = null,
  onRetryPrompts,
  onPromptUsed,
  attachedIds = NO_IDS,
  onAskAbout,
}: {
  /** Captures attached to the next question in the ask bar. */
  attachedIds?: ReadonlySet<string>;
  /** Shows "Ask Eavesy about this" on captures with words. */
  onAskAbout?: AskAbout;
  /** Bumped by every native "recordings changed" event. */
  refreshRevision: number;
  /** Bumped each time the panel opens: search and filter start fresh. */
  openKey: number;
  /** What a menu or another window asked the library to show: a search, a kind, or everything. */
  searchRequest?: { query: string; filter: HistoryFilter; nonce: number } | null;
  /** A capture to show: "Open" on its result opens it; one just saved here (`kind`, when known) is only selected. */
  captureRequest?: { id: string; nonce: number; open: boolean; kind: 'notes' | null } | null;
  /** It is on screen, or the user moved on: asking again takes a new request. */
  onCaptureShown: () => void;
  /** Files or images were pasted into the search: they are saved at once. */
  onPasteFiles?: () => void;
  /** Saved prompts the search can find; null when signed out or still loading. */
  prompts?: SavedPrompt[] | null;
  /** Why the saved prompts couldn't be loaded. */
  promptsError?: string | null;
  onRetryPrompts?: () => void;
  /** Counts a pasted prompt. */
  onPromptUsed?: (id: string) => void;
  /** The capture the toolbar shows while it runs; it joins the list once written down. */
  liveId: string | null;
  /** A capture is starting, running or being written down. */
  hasLive: boolean;
  /** The Talk shortcut as shown ("Fn", "⌘⇧D"), for the empty state's hint. */
  dictationHotkey: string;
  /** Undefined while the account is still being looked up. */
  signedIn: boolean | undefined;
  onSignIn: () => void;
  flash: Flash;
  runTask: RunTask;
  searchRef: RefObject<HTMLInputElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [player] = useState(() => new Playback(captureMediaUrl));
  useEffect(() => player.close, [player]);
  const [filter, setFilter] = useState<HistoryFilter | 'favorites'>('all');
  const [now, setNow] = useState(() => Date.now());
  const [mountedAt] = useState(() => Date.now());
  // What agents flagged in captures, read again each time the panel opens.
  const feedback = useAgentFeedback(signedIn === true);
  const reloadFeedback = feedback.reload;
  useEffect(() => { reloadFeedback(); }, [openKey, reloadFeedback]);
  const flagsById = useMemo(() => {
    const byId = new Map<string, AgentFeedback[]>();
    for (const item of feedback.items) {
      if (item.targetType === 'prompt') continue;
      for (const id of feedbackTargetIds(item)) byId.set(id, [...(byId.get(id) ?? []), item]);
    }
    return byId;
  }, [feedback.items]);
  // One callback for every row, so a row re-renders only when its own reports change.
  const feedbackRef = useRef(feedback);
  feedbackRef.current = feedback;
  const resolveFlags = useCallback<ResolveFlags>((ids, how) => {
    void (how === 'fixed' ? feedbackRef.current.markFixed(ids) : feedbackRef.current.dismiss(ids));
  }, []);
  useEffect(() => { if (feedback.error) flash(feedback.error, 5000, 'warn'); }, [feedback.error, flash]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  // Each opening starts from everything, so a capture made meanwhile is never filtered out.
  useEffect(() => {
    setQuery('');
    setFilter('all');
  }, [openKey]);
  // Asked for by a menu or another window, so it overrides the fresh-open clear.
  useEffect(() => {
    if (!searchRequest) return;
    setQuery(searchRequest.query);
    setFilter(searchRequest.filter);
    setSelectedId(null);
    requestAnimationFrame(() => { if (searchRef.current) focusSearch(searchRef.current); });
  }, [searchRequest, searchRef]);

  useEffect(() => {
    if (!captureRequest) return;
    setQuery('');
    setFilter((current) => filterShowing(current, captureRequest.kind));
  }, [captureRequest]);

  // A search starting with "/" looks only for saved prompts, and only then does Return paste
  // one: Return in an ordinary search must never type into another app.
  const onlyPrompts = promptsOnly(query);
  const captureQuery = onlyPrompts ? '' : query;
  const promptHits = useMemo(() => matchPrompts(prompts ?? [], query).slice(0, PROMPT_HITS), [prompts, query]);
  // One paste per Return, however fast it is pressed again.
  const pasting = useRef(false);
  const pastePrompt = useCallback((prompt: SavedPrompt) => {
    if (pasting.current) return;
    pasting.current = true;
    runTask(async () => {
      try {
        await pasteToFrontmost(fillPrompt(prompt.body), false);
        setQuery('');
        onPromptUsed?.(prompt.id);
      } finally {
        pasting.current = false;
      }
    }, 'Couldn’t paste that');
  }, [onPromptUsed, runTask]);

  const history = useHistoryPage(refreshRevision, captureQuery, filter, openKey);
  const rows = history.page?.items ?? NO_ROWS;
  const visible = useMemo(
    () => (onlyPrompts ? NO_ROWS : rows.filter((rec) => rec.id !== liveId)),
    [onlyPrompts, rows, liveId],
  );
  const counts = history.page?.counts ?? NO_COUNTS;
  const groups = useMemo(() => {
    if (filter !== 'all' || query.trim()) return groupByDay(visible, now);
    const pinned = visible.filter(row => row.pinned);
    if (!pinned.length) return groupByDay(visible, now);
    return [{ label: 'Pinned', items: pinned }, ...groupByDay(visible.filter(row => !row.pinned), now)];
  }, [visible, now, filter, query]);

  const openPlace = (place: (typeof PLACES)[number]) => runTask(() => showClipboard(place.view), `Couldn’t open ${place.label.toLowerCase()}`);

  const view = historyView(history.page, history.error, hasLive);
  const typed = query.trim() !== '';
  const searching = typed || filter !== 'all';
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setSelectedId(null);
    setExpandedIds(new Set());
  }, [openKey]);
  // The capture "Open" asked for, once its row is here: it can land a moment after the panel.
  useEffect(() => {
    if (!captureRequest || query || filter !== filterShowing(filter, captureRequest.kind)) return;
    if (!visible.some((rec) => rec.id === captureRequest.id)) return;
    setSelectedId(captureRequest.id);
    if (captureRequest.open) setExpandedIds(new Set([captureRequest.id]));
    requestAnimationFrame(() => {
      scrollRef.current?.querySelector(`[data-capture-id="${CSS.escape(captureRequest.id)}"]`)?.scrollIntoView({ block: 'nearest' });
    });
    onCaptureShown();
  }, [captureRequest, visible, query, filter, scrollRef, onCaptureShown]);
  const selectRow = useCallback((id: string) => setSelectedId(id), []);
  const toggleExpandRow = useCallback((id: string, next: boolean) => {
    setExpandedIds((prev) => {
      const copy = new Set(prev);
      if (next) copy.add(id);
      else copy.delete(id);
      return copy;
    });
  }, []);
  const pick = useCallback((id: string) => {
    setSelectedId(id);
    const rowEl = scrollRef.current?.querySelector(`[data-capture-id="${CSS.escape(id)}"]`);
    if (rowEl instanceof HTMLElement) rowEl.scrollIntoView({ block: 'nearest' });
  }, [scrollRef]);
  /** The row the arrows picked, while it is one of the rows that answer the search in use. */
  const pickedRow = history.settled && selectedId ? visible.find((rec) => rec.id === selectedId) : undefined;
  const picked = pickedRow?.id ?? null;
  const moveSelection = useCallback((delta: 1 | -1) => {
    if (!visible.length) return;
    const nextRec = visible[stepRow(picked ? visible.findIndex((r) => r.id === picked) : -1, delta, visible.length)];
    if (nextRec) pick(nextRec.id);
  }, [visible, picked, pick]);
  const activate = useCallback((id: string) => {
    const rec = visible.find((r) => r.id === id);
    if (!rec) return;
    if (rec.source === 'screenshot' || rec.source === 'image') {
      const thumb = scrollRef.current?.querySelector(`[data-capture-id="${CSS.escape(rec.id)}"] .ev-thumb[data-kind="image"]`);
      if (thumb instanceof HTMLElement) thumb.click();
      return;
    }
    toggleExpandRow(rec.id, !expandedIds.has(rec.id));
  }, [visible, scrollRef, expandedIds, toggleExpandRow]);

  // Arrows and Return act on the rows that answer the search and filter in use. Pressed before
  // those rows are here, they wait for them, so they never land on a row from the list before.
  const queued = useRef<{ arrows: (1 | -1)[]; open: boolean }>({ arrows: [], open: false });
  const forget = useCallback(() => { queued.current = { arrows: [], open: false }; }, []);
  useEffect(forget, [query, filter, openKey, forget]);
  // Another search or filter is another list: it starts at its top.
  useLayoutEffect(() => { scrollRef.current?.scrollTo({ top: 0 }); }, [query, filter, scrollRef]);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const menuShown = useCallback(() => setMenuFor(null), []);
  /** ⌘K: the picked capture's actions, without tabbing to its ⋯ button. */
  const onActionsKey = useCallback((e: ReactKeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'k' || !picked) return;
    e.preventDefault();
    setMenuFor(picked);
  }, [picked]);
  const searchNow = history.searchNow;
  const onArrow = useCallback((delta: 1 | -1) => {
    if (history.settled) { moveSelection(delta); return; }
    queued.current.arrows.push(delta);
    searchNow();
  }, [history.settled, moveSelection, searchNow]);
  const onReturn = useCallback(() => {
    if (picked) activate(picked);
    else if (!history.settled) {
      if (queued.current.arrows.length) queued.current.open = true;
      searchNow();
    }
  }, [picked, activate, history.settled, searchNow]);
  // Before the rows are painted, so a Return right after them already finds the pick made.
  useLayoutEffect(() => {
    if (history.failed) { forget(); return; }
    if (!history.settled) return;
    // A pick or an open capture that is not in these rows is let go, or it would come back by itself.
    setSelectedId((id) => (id && !visible.some((rec) => rec.id === id) ? null : id));
    setExpandedIds((ids) => {
      const kept = [...ids].filter((id) => visible.some((rec) => rec.id === id));
      return kept.length === ids.size ? ids : new Set(kept);
    });
    const { arrows, open } = queued.current;
    if (!arrows.length) return;
    forget();
    const rec = visible[arrows.reduce<number>((at, delta) => stepRow(at, delta, visible.length), -1)];
    if (!rec) return;
    pick(rec.id);
    if (open) activate(rec.id);
  }, [history.settled, history.failed, visible, activate, pick, forget]);

  return (
    <>
      {history.error && (
        <div role="alert" className="ev-banner">
          <span>Couldn’t load your captures: {history.error}</span>
          <button type="button" className="ev-link" onClick={history.retry}>Try again</button>
        </div>
      )}
      {view !== 'empty' && (
        <div className="ev-search-wrap">
          <div className="ev-search-row">
          <label
            className="ev-search-bar"
            data-active={typed}
            title={prompts?.length ? `${SEARCH_SCOPE[filter]} (/), or start with / for prompts` : `${SEARCH_SCOPE[filter]} (/)`}
          >
            <Search size={14} strokeWidth={1.75} aria-hidden />
            <input
              {...AS_TYPED}
              ref={searchRef}
              type="search"
              value={query}
              placeholder={SEARCH_SCOPE[filter]}
              aria-label={SEARCH_SCOPE[filter]}
              onChange={(e) => { setQuery(e.target.value); setSelectedId(null); onCaptureShown(); }}
              onPaste={(e) => {
                const text = e.clipboardData.getData('text/plain');
                if (!wordsOverFiles(text, e.clipboardData.files) && onPasteFiles && e.clipboardData.files.length) {
                  e.preventDefault();
                  onPasteFiles();
                }
              }}
              onKeyDown={(e) => {
                onActionsKey(e);
                if (e.key === 'Enter' && onlyPrompts && promptHits[0] && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (!e.repeat) pastePrompt(promptHits[0]);
                } else if (e.key === 'ArrowDown' && !e.nativeEvent.isComposing && !onlyPrompts) {
                  e.preventDefault();
                  onArrow(1);
                } else if (e.key === 'ArrowUp' && !e.nativeEvent.isComposing && !onlyPrompts) {
                  e.preventDefault();
                  onArrow(-1);
                } else if (e.key === 'Enter' && !onlyPrompts && !e.nativeEvent.isComposing) {
                  // Opens only what the arrows picked. Otherwise Return means "search", and says so.
                  e.preventDefault();
                  onReturn();
                } else if (e.key === 'Escape' && query) {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery('');
                }
              }}
            />
            {typed ? (
              <button
                type="button"
                className="ev-search-clear"
                aria-label="Clear search"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { setQuery(''); searchRef.current?.focus(); }}
              >
                <X size={13} strokeWidth={2} aria-hidden />
              </button>
            ) : (
              <Kbd keys="/" className="ev-search-hint" />
            )}
          </label>
          {/* The other places things are kept: each opens in its own window. Named in full with
              room for it, and behind one named button without: never as bare icons. */}
          <span className="ev-places" role="group" aria-label="Other places on this computer">
            {PLACES.map((place) => (
              <button key={place.view} type="button" className="ev-place" title={place.title} onClick={() => openPlace(place)}>
                <place.icon size={15} strokeWidth={1.75} aria-hidden />
                {place.label}
              </button>
            ))}
          </span>
          <span className="ev-places-menu">
            <Menu
              align="end"
              trigger={<button type="button" className="ev-place" title="Screenshots, clipboard and downloads">More <ChevronDown size={13} strokeWidth={2} aria-hidden /></button>}
              items={PLACES.map((place) => ({ label: place.label, icon: place.icon, onSelect: () => openPlace(place) }))}
            />
          </span>
          </div>
          <div
            className="ev-filters"
            role="group"
            aria-label="Show"
            // Down goes from the filter just chosen into what it shows, so Enter then opens a capture.
            onKeyDown={(e) => {
              if (e.key !== 'ArrowDown' || onlyPrompts) return;
              e.preventDefault();
              scrollRef.current?.focus({ preventScroll: true });
              onArrow(1);
            }}
          >
            <IconButton label="Favorites" icon={Star} filled={filter === 'favorites'} pressed={filter === 'favorites'}
              onClick={() => { setFilter(filter === 'favorites' ? 'all' : 'favorites'); onCaptureShown(); }} />
            {FILTERS.map((f) => (
              <Chip
                key={f.value}
                data-all={f.value === 'all' || undefined}
                data-kind={f.value === 'all' ? undefined : f.value}
                selected={filter === f.value}
                // How many there are of each kind, not how many match, so not while searching.
                count={!typed && (searching || counts[f.value] > 0) ? counts[f.value] : undefined}
                onClick={() => { setFilter(filter === f.value ? 'all' : f.value); onCaptureShown(); }}
              >
                {f.value !== 'all' && <span className="ev-kind-dot" aria-hidden />}
                {f.label}
              </Chip>
            ))}
          </div>
        </div>
      )}
      {/* Above the list, not in it, so moving through the results never scrolls it away. */}
      {typed && !onlyPrompts && !history.failed && (
        <p className="ev-search-status" role="status">
          <span>{searchStatus({ query, searching: !history.settled, count: visible.length, more: history.page?.nextOffset != null })}</span>
          {history.settled && visible.length > 0 && !picked && <span className="ev-search-how"><Kbd keys="↓" /> to pick one</span>}
          {pickedRow && <span className="ev-search-how"><Kbd keys="↩" /> to open<span className="sr-only"> {pickedRow.title || kindLabel(pickedRow)}</span></span>}
        </p>
      )}
      <MiniPlayer player={player} />
      {view === 'empty' ? (
        <div className="ev-empty">
          <Mascot size={72} state="idle" />
          <Bubble tail="bottom">
            It’s quiet up here. Hold <Kbd keys={dictationHotkey === FN || !dictationHotkey ? 'fn' : dictationHotkey} /> and talk, or drop something in below.
          </Bubble>
          <span className="ev-empty-pointer" aria-hidden />
        </div>
      ) : (
        <div
          ref={scrollRef}
          data-capture-history
          className="ev-scroll"
          tabIndex={-1}
          aria-busy={view === 'loading' || history.loading || undefined}
          data-searching={(typed && !onlyPrompts && !history.settled) || undefined}
          onKeyDown={(e) => {
            // A ⋯ button that has the keyboard opens its own menu with ↓: the pick must not move under it.
            if (e.defaultPrevented) return;
            if ((e.target as HTMLElement | null)?.closest('input, textarea, [role="menu"], [role="dialog"]')) return;
            onActionsKey(e);
            if (e.key === 'ArrowDown') { e.preventDefault(); onArrow(1); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); onArrow(-1); }
            else if (e.key === 'Enter' && !(e.target as HTMLElement | null)?.closest('button, a, summary')) { e.preventDefault(); onReturn(); }
          }}
        >
          {promptHits.length > 0 && (
            <section className="ev-group" aria-label="Prompts">
              <h2 className="ev-gh">Prompts</h2>
              {promptHits.map((prompt, i) => (
                <PromptRow key={prompt.id} prompt={prompt} query={query} first={onlyPrompts && i === 0} onPaste={() => pastePrompt(prompt)} flash={flash} runTask={runTask} />
              ))}
            </section>
          )}
          {groups.map((group) => (
            <section key={group.label} className="ev-group" aria-label={group.label}>
              <h2 className="ev-gh">{group.label}</h2>
              {group.items.map((rec) => (
                <div key={rec.id} className={rec.startedAt >= mountedAt ? 'ev-grow' : undefined}>
                  <CaptureRow
                    player={player}
                    rec={rec}
                    query={query}
                    signedIn={signedIn}
                    onSignIn={onSignIn}
                    flash={flash}
                    runTask={runTask}
                    attached={attachedIds.has(rec.id)}
                    selected={picked === rec.id}
                    onSelect={selectRow}
                    expanded={expandedIds.has(rec.id)}
                    onToggleExpand={toggleExpandRow}
                    onAskAbout={onAskAbout}
                    flags={flagsById.get(rec.id)}
                    onResolveFlags={resolveFlags}
                    menuAsked={menuFor === rec.id}
                    onMenuShown={menuShown}
                  />
                </div>
              ))}
            </section>
          ))}
          {history.page?.nextOffset != null && (
            <button type="button" className="ev-link" disabled={history.busy} onClick={() => void history.loadMore()}>
              {history.loading ? 'Loading…' : 'Load more captures'}
            </button>
          )}
          {onlyPrompts && promptHits.length === 0 && (
            prompts === null && promptsError ? (
              <p className="ev-empty-search">
                Couldn’t load your prompts. <button type="button" className="ev-link" onClick={onRetryPrompts}>Try again</button>
              </p>
            ) : (
              <p className="ev-empty-search">
                {!prompts?.length
                  ? 'No saved prompts yet. Add one in Settings → Prompts.'
                  : query.trim().length > 1 ? `No prompts match “${query.trim().slice(1).trim()}”.` : 'No saved prompts yet.'}
              </p>
            )
          )}
          {!onlyPrompts && searching && visible.length === 0 && promptHits.length === 0 && history.settled && (
            <p className="ev-empty-search">
              {query.trim() ? 'Try fewer or different words.' : filter === 'favorites' ? 'Choose Add to favorites from a capture’s ⋯ menu.' : 'Nothing here yet.'}
            </p>
          )}
        </div>
      )}
    </>
  );
});
