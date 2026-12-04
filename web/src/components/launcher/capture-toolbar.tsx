'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { AudioLines, Camera, Clapperboard, ScanText, Square, Users, X } from 'lucide-react';
import { DISCARD_ASKS_AFTER_SEC, DISCARD_CONFIRM_MS } from './discard';
import { clock } from './history-model';
import { onMeetingAttachment } from '@/lib/desktop/bridge';
import { talkHint, FN } from './shortcut-keys';
import { ToolbarSegment, ToolbarShelf } from './ui';
import { useLiveLines } from './use-live-lines';

export type CaptureKind = 'talk' | 'meeting' | 'video';

/** A capture that is starting, running, or being written down. */
export interface LiveCapture {
  /** Null while it is still starting. */
  sessionId: string | null;
  kind: CaptureKind;
  /** `thinking` once stopped, while the words are written down. */
  phase: 'listening' | 'thinking';
  /** When it started; the live bar counts from here on its own clock. */
  startedAtMs: number | null;
}

/** True for a moment after a screenshot joins this meeting. */
function useScreenshotAdded(sessionId: string | null): boolean {
  const [added, setAdded] = useState(false);
  useEffect(() => {
    if (!sessionId) return;
    let timer = 0;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void onMeetingAttachment((id, kind) => {
      if (id !== sessionId || kind !== 'screenshot') return;
      setAdded(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setAdded(false), 2_000);
    }).then((stop) => { if (disposed) stop(); else unlisten = stop; });
    return () => { disposed = true; window.clearTimeout(timer); unlisten?.(); };
  }, [sessionId]);
  return added;
}

/** Seconds since `startedAtMs`, ticking once a second only inside the live bar. */
function secondsSince(startedAtMs: number | null): number {
  return startedAtMs === null ? 0 : Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
}

/** Seconds since `startedAtMs`, ticking once a second only inside the live bar. */
function useElapsed(startedAtMs: number | null): number {
  const [elapsed, setElapsed] = useState(() => secondsSince(startedAtMs));
  useEffect(() => {
    setElapsed(secondsSince(startedAtMs));
    if (startedAtMs === null) return;
    const timer = window.setInterval(() => setElapsed(secondsSince(startedAtMs)), 1000);
    return () => window.clearInterval(timer);
  }, [startedAtMs]);
  return elapsed;
}

/**
 * Four capture buttons named by purpose under a "New capture" heading
 * (DESIGN.md §5), with where they save beside it. While a capture runs, the
 * buttons become the live bar: the one place the panel says it is recording,
 * with the newest words, the time, and Stop.
 */
export function CaptureToolbar({
  live,
  busy,
  dictationHotkey,
  destination,
  onTalk,
  onMeeting,
  onScreenshot,
  onScreenContext,
  onVideo,
  onStop,
  onCancel,
}: {
  /** The capture running now, if any. */
  live: LiveCapture | null;
  /** A capture is starting or a screenshot is being taken. */
  busy: boolean;
  dictationHotkey: string;
  /** Where the next capture is filed (the project chip), when signed in. */
  destination?: ReactNode;
  onTalk: () => void;
  onMeeting: () => void;
  onScreenshot: () => void;
  onScreenContext?: () => void;
  onVideo: () => void;
  onStop: () => void;
  /** Ends the capture without saving it. */
  onCancel: () => void;
}) {
  const fn = dictationHotkey === FN || dictationHotkey === 'fn';
  return (
    <section className="ev-toolbar" aria-label={live ? 'Recording' : 'New capture'}>
      {live ? <LiveBar live={live} stopKey={live.kind === 'talk' ? (fn ? 'fn' : dictationHotkey) : ''} onStop={onStop} onCancel={onCancel} onScreenshot={busy ? undefined : onScreenshot} /> : (
        <div className="ev-toolbar-row">
          <ToolbarShelf>
            <ToolbarSegment
              icon={AudioLines}
              tone="voice"
              label="Talk"
              kbd={fn ? 'fn' : undefined}
              hint={talkHint(fn ? FN : dictationHotkey)}
              disabled={busy || !!live}
              onClick={onTalk}
            />
            <ToolbarSegment icon={Users} tone="meeting" label="Meeting" hint="Records both sides of a call" disabled={busy || !!live} onClick={onMeeting} />
            <ToolbarSegment icon={Camera} tone="screen" label="Screenshot" hint="Pick an area to save" disabled={busy || !!live} onClick={onScreenshot} />
            {onScreenContext && (
              <ToolbarSegment icon={ScanText} tone="screen" label="Context" hint="Capture app, text, and window for AI agents" disabled={busy || !!live} onClick={onScreenContext} />
            )}
            <ToolbarSegment icon={Clapperboard} tone="screen" label="Video" hint="Record your screen and mic" disabled={busy || !!live} onClick={onVideo} />
          </ToolbarShelf>
          {destination && <span className="ev-toolbar-dest">{destination}</span>}
        </div>
      )}
    </section>
  );
}

const LIVE_LABEL: Record<CaptureKind, string> = { talk: 'Listening', meeting: 'Meeting', video: 'Recording screen' };

/** Lines the live card keeps, the same count the pill shows, so nothing you were reading moves. */
export const LIVE_CARD_LINES = 4;

/**
 * The pill, carried into the panel: the same card, coral light and
 * newest lines, in place of the capture shelf. The title bar's mascot is the
 * only mascot while it runs.
 */
function LiveBar({ live, stopKey, onStop, onCancel, onScreenshot }: { live: LiveCapture; stopKey: string; onStop: () => void; onCancel: () => void; onScreenshot?: () => void }) {
  const lines = useLiveLines(live.sessionId, LIVE_CARD_LINES);
  const added = useScreenshotAdded(live.kind === 'meeting' ? live.sessionId : null);
  const elapsed = useElapsed(live.sessionId !== null ? live.startedAtMs : null);
  // Past a short note, Cancel asks first: the × turns into Discard for a moment.
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(false), DISCARD_CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [confirming]);
  const cancel = () => {
    if (elapsed >= DISCARD_ASKS_AFTER_SEC && !confirming) { setConfirming(true); return; }
    setConfirming(false);
    onCancel();
  };
  const thinking = live.phase === 'thinking';
  const started = live.sessionId !== null;
  const label = thinking ? 'Writing it down…' : !started ? 'Starting…' : added ? 'Screenshot added' : LIVE_LABEL[live.kind];
  const stopTitle = `Stop and save${stopKey ? ` (${stopKey})` : ''}`;
  return (
    <div className="ev-livebar" data-phase={live.phase}>
      <div className="ev-livebar-head">
        {!thinking && started && <span className="ev-livebar-dot" aria-hidden />}
        <span className="ev-livebar-label" role="status">{label}</span>
        {started && !thinking && <span className="ev-livebar-time">{clock(elapsed)}</span>}
        <span className="ev-livebar-spacer" />
        {!thinking && started && live.kind === 'meeting' && (
          <button type="button" className="ev-livebar-shot" onClick={onScreenshot} disabled={!onScreenshot} title="Add a screenshot to this meeting" aria-label="Add a screenshot to this meeting">
            <Camera size={14} aria-hidden />
          </button>
        )}
        {!thinking && started && (confirming
          ? <button type="button" className="ev-livebar-discard" onClick={cancel} title="Click again to throw this recording away">Discard</button>
          : <button type="button" className="ev-livebar-cancel" onClick={cancel} title="Cancel: throw this recording away without saving" aria-label="Cancel recording">
            <X size={14} aria-hidden />
          </button>
        )}
        {!thinking && started && (
          <button type="button" className="ev-livebar-stop" onClick={onStop} title={stopTitle} aria-label={stopTitle}>
            <Square size={9} strokeWidth={0} fill="currentColor" aria-hidden />
            Stop
          </button>
        )}
      </div>
      {lines.length > 0 && (
        <div className="ev-livebar-lines" aria-live="off">
          {lines.map((line, i) => (
            <p key={i} data-latest={i === lines.length - 1 || undefined}>{line.text}</p>
          ))}
        </div>
      )}
    </div>
  );
}
