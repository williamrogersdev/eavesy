'use client';

import { useEffect, useMemo, useState } from 'react';
import { liveTranscript, onLiveCaption, onLiveTranscript } from '@/lib/desktop/bridge';
import { addCaption, dropStored, EMPTY_RUNNING, liveView, type RunningTranscript, type LiveLine, type LiveRow } from '@/lib/desktop/live-captions';

const RELOAD_AFTER_MS = 150;

/** The newest lines heard in a live capture: cloud lines, then what the Mac is still hearing. */
export function useLiveLines(sessionId: string | null, keep: number): LiveRow[] {
  const [lines, setLines] = useState<LiveLine[]>([]);
  const [running, setRunning] = useState<RunningTranscript>(EMPTY_RUNNING);
  useEffect(() => {
    setLines([]);
    setRunning(EMPTY_RUNNING);
    if (!sessionId) return;
    let disposed = false;
    const offs: (() => void)[] = [];
    let revision = 0;
    const read = () => {
      const request = ++revision;
      void liveTranscript(sessionId).then((next) => {
        if (disposed || request !== revision) return;
        setLines(next);
        setRunning((prev) => dropStored(prev, next));
      }).catch(() => {});
    };
    // Lines arrive in bursts, and each read is the whole transcript: one read per burst.
    let waiting: number | undefined;
    const reload = () => {
      waiting ??= window.setTimeout(() => { waiting = undefined; read(); }, RELOAD_AFTER_MS);
    };
    void Promise.all([
      onLiveTranscript((id) => { if (id === sessionId) reload(); }),
      onLiveCaption((caption) => {
        if (!disposed && caption.sessionId === sessionId) setRunning((prev) => addCaption(prev, caption));
      }),
    ]).then((listeners) => { if (disposed) listeners.forEach((off) => off()); else { offs.push(...listeners); read(); } });
    return () => { disposed = true; window.clearTimeout(waiting); offs.forEach((off) => off()); };
  }, [sessionId]);
  return useMemo(() => liveView(lines, [...running.finals, ...Object.values(running.partials)], keep), [lines, running, keep]);
}
