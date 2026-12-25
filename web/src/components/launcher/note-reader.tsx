import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, ChevronsDown, Copy, Pause, Pencil, Play, RotateCcw, X } from 'lucide-react';
import { copyText, dictationDraft, originalTranscript, noteOffsets } from '@/lib/desktop/bridge';
import type { Recording } from '@/lib/launcher/types';
import { loadRecordingDetails } from '@/lib/launcher/data';
import { clock, highlightParts, plainTranscript, timeOfDay } from './history-model';
import { passages, timedPhrases } from './note-model';
import type { Playback, Track } from './playback';
import { Button, Chip, IconButton, Select } from './ui';
import { AS_TYPED } from '@/lib/as-typed';

const speeds = ['0.75', '1', '1.25', '1.5', '2'].map(value => ({ value, label: value + '×' }));

function Transport({ player, track, mini = false }: { player: Playback; track: Track; mini?: boolean }) {
  const state = useSyncExternalStore(player.subscribe, player.snapshot, () => null);
  const speed = useSyncExternalStore(player.subscribe, player.rate, () => 1);
  const active = state?.id === track.id ? state : null;
  const status = active?.status;
  const duration = active?.duration || track.duration;
  const position = active?.position ?? 0;
  return <div className="ev-transport">
    <IconButton icon={status === 'failed' ? RotateCcw : status === 'loading' ? X : status === 'playing' ? Pause : Play}
      label={status === 'failed' ? 'Retry audio' : status === 'loading' ? 'Cancel playback' : status === 'playing' ? 'Pause' : 'Play audio'}
      onClick={() => void player.toggle(track)} />
    {mini && <strong>{track.title}</strong>}
    {status === 'failed' ? <span role="alert">Audio unavailable</span> : <>
      <time>{clock(Math.floor(position))}</time>
      <input type="range" min={0} max={duration || 1} step={0.1} value={position}
        aria-label="Seek audio" aria-valuetext={clock(position)} disabled={!duration}
        onChange={e => active ? player.seek(Number(e.target.value)) : void player.toggle(track, Number(e.target.value))} />
      <time>{clock(duration)}</time>
    </>}
    {!mini && <Select label="Playback speed" options={speeds} value={String(speed)}
      onChange={speed => player.setSpeed(Number(speed))} />}
    {mini && <IconButton label="Stop playback" icon={X} onClick={player.close} />}
  </div>;
}

export function MiniPlayer({ player }: { player: Playback }) {
  const state = useSyncExternalStore(player.subscribe, player.snapshot, () => null);
  return state ? <aside aria-label="Audio player" className="ev-mini-player"><Transport mini player={player} track={state} /></aside> : null;
}

export function NoteReader({ rec, heading, track, player, text, changed, query, onBack, onEdit, editLabel = 'Edit transcript' }: {
  rec: Recording; heading: string; track: Track; player: Playback; text: string; changed: boolean;
  query: string; onBack: () => void; onEdit?: () => void; editLabel?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const latest = useRef(rec);
  latest.current = rec;
  const [full, setFull] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const [original, setOriginal] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<{ id: string; words: string } | null>(null);
  useEffect(() => {
    let active = true;
    if (rec.hasAudio) void dictationDraft(rec.id).then(words => {
      if (active && words) setRecovery({ id: rec.id, words });
    }).catch(() => { /* Older builds do not save delivery drafts. */ });
    return () => { active = false; };
  }, [rec.id, rec.hasAudio, rec.revision]);
  const [raw, setRaw] = useState(false);
  const [find, setFind] = useState(query);
  const [notice, setNotice] = useState('');
  const [reading, setReading] = useState(false);
  const status = useSyncExternalStore(player.subscribe, () => {
    const current = player.snapshot();
    return current?.id === rec.id ? current.status : null;
  }, () => null);
  const minimized = useRef(false);
  // Before paint and before the dialog leaves the page: closing it then hands the keys back to
  // whatever had them, so the arrows go on from the capture that was open.
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => {
      node.close();
      if (!minimized.current && player.snapshot()?.id === rec.id) player.close();
    };
  }, [player, rec.id]);
  useEffect(() => {
    if (!rec.transcriptTruncated || changed) return;
    let active = true;
    setFailed(false);
    void loadRecordingDetails(latest.current).then(result => {
      if (active) setFull(result.transcript ?? '');
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [rec.id, rec.revision, rec.transcriptTruncated, changed, attempt]);
  const source = raw && original !== null ? original : rec.transcriptTruncated && !changed ? full : rec.transcript;
  const shown = raw || (!changed && rec.transcriptTruncated) ? plainTranscript(source ?? '') : text;
  const [local, setLocal] = useState<{ text: string; offsets: [number, number][] } | null>(null);
  useEffect(() => {
    if (!rec.hasAudio || raw || changed || !source || source !== shown || rec.revision === undefined) return;
    let active = true;
    void noteOffsets(rec.id, rec.revision).then(offsets => {
      if (active && offsets?.length) setLocal({ text: source, offsets });
    }).catch(() => { /* Older, moved or edited notes can still play without alignment. */ });
    return () => { active = false; };
  }, [rec.id, rec.revision, rec.hasAudio, raw, changed, source, shown]);
  const lines = useMemo(() => {
    if (!raw && !changed && local?.text === shown) {
      const timed = timedPhrases(shown, local.offsets, rec.durationSec);
      if (timed) return timed;
    }
    return passages(source ?? '', shown, rec.durationSec);
  }, [raw, changed, local, source, shown, rec.durationSec]);
  const parts = useMemo(() => lines.map(line => highlightParts(line.text, find)), [lines, find]);
  const hits = useMemo(() => parts.flatMap((line, i) => line.filter(p => p.hit).map(() => i)), [parts]);
  const titleParts = useMemo(() => highlightParts(track.title, find), [track.title, find]);
  const inTitle = titleParts.some(p => p.hit);
  const [hit, setHit] = useState(-1);
  // Opened from a search: at its first match, once the whole note is here. It only shows it; no audio starts.
  const landed = useRef(!query);
  useEffect(() => {
    if (landed.current || !hits.length) return;
    landed.current = true;
    if (find !== query) return;
    setHit(0);
    body.current?.querySelector('mark')?.scrollIntoView({ block: 'center' });
  }, [hits, find, query]);
  // A spoken note's timing arrives after its text and splits it into more lines, which moves the match.
  const placed = useRef(local);
  useLayoutEffect(() => {
    if (placed.current === local) return;
    placed.current = local;
    if (hit >= 0) body.current?.querySelectorAll('mark')[hit]?.scrollIntoView({ block: 'center' });
  }, [local, hit]);
  // The transport updates continuously. Render the transcript only on phrase changes.
  const active = useSyncExternalStore(player.subscribe, () => {
    const current = player.snapshot();
    if (current?.id !== rec.id) return -1;
    let lo = 0, hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const at = lines[mid].at;
      if (at === null || at > current.position) hi = mid;
      else lo = mid + 1;
    }
    return lo - 1;
  }, () => -1);
  useEffect(() => {
    if (active >= 0 && !find && status === 'playing') {
      body.current?.children[active]?.scrollIntoView({ block: 'nearest' });
    }
  }, [active, find, status]);
  const words = useMemo(() => shown.match(/\S+/g)?.length ?? 0, [shown]);
  const jump = (index: number) => {
    setHit(index);
    body.current?.querySelectorAll('mark')[index]?.scrollIntoView({ block: 'nearest' });
    const at = lines[hits[index]]?.at;
    if (rec.hasAudio && at != null) void player.toggle(track, at);
  };
  const compare = async () => {
    setNotice('');
    setHit(-1);
    if (raw) { setRaw(false); return; }
    setReading(true);
    try {
      const saved = original ?? await originalTranscript(rec.id);
      if (!saved) { setNotice('No separate original was saved.'); return; }
      setOriginal(saved);
      setRaw(true);
    } catch { setNotice('Couldn’t load the original. Try again.'); }
    finally { setReading(false); }
  };
  const loading = !changed && rec.transcriptTruncated && full === null;
  let match = 0;
  return <dialog ref={dialog} role="dialog" data-state="open" aria-label={heading} className="ev-reader"
    onCancel={onBack} onClick={e => e.stopPropagation()} onKeyDown={e => {
      e.stopPropagation();
      // The menu this was opened from can still hold Esc for a moment, and then the browser's own
      // closing never comes. Esc in the find field clears it first, and a list open over this one is its own.
      const inFind = e.target instanceof HTMLInputElement && e.target.type === 'search' && e.target.value !== '';
      if (e.key !== 'Escape' || e.nativeEvent.isComposing || inFind || !e.currentTarget.contains(e.target as Node)) return;
      e.preventDefault();
      onBack();
    }}>
    <header>
      <IconButton label="Back" icon={ArrowLeft} onClick={onBack} />
      <strong>{heading}</strong>
      {onEdit && !raw && <IconButton label={editLabel} icon={Pencil} onClick={onEdit} />}
      <Button variant="primary" size="sm" icon={Copy} disabled={!!loading || !shown} onClick={() => {
        void copyText(shown).then(() => setNotice('Copied'), () => setNotice('Couldn’t copy text.'));
      }}>Copy text</Button>
    </header>
    <div className="ev-reader-info">
      <h2 dir="auto">{titleParts.map((part, i) => part.hit ? <mark key={i} className="ev-hl">{part.text}</mark> : part.text)}</h2>
      <div>{new Date(rec.startedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })} · {timeOfDay(rec.startedAt)} · {words} {words === 1 ? 'word' : 'words'}{rec.savedBy && <> · Saved by {rec.savedBy}</>}</div>
      {recovery?.id === rec.id && <div>
        Recovery draft · Saved on this device
        <Button variant="quiet" size="sm" icon={Copy} onClick={() => {
          void copyText(recovery.words).then(() => setNotice('Copied dictation'), () => setNotice('Couldn’t copy dictation.'));
        }}>Copy finished dictation</Button>
      </div>}
      {rec.hasAudio && <Transport player={player} track={track} />}
      <div className="ev-find">
        <input {...AS_TYPED} type="search" aria-label="Find in note" placeholder="Find in note" value={find}
          onChange={e => { setFind(e.target.value); setHit(-1); }}
          onKeyDown={e => { if (e.key === 'Enter' && hits.length) jump((hit + 1) % hits.length); }} />
        {find && <Button size="sm" variant="quiet" disabled={!hits.length} onClick={() => jump((hit + 1) % hits.length)}>
          {hits.length ? (hit < 0 ? hits.length + (hits.length === 1 ? ' match' : ' matches') : (hit + 1) + ' / ' + hits.length) + ' ›' : inTitle ? 'Only in the title' : 'No matches'}
        </Button>}
        {rec.hasAudio && <Chip selected={raw} disabled={reading || !!loading} onClick={() => void compare()}>{raw ? 'Show current' : 'Original'}</Chip>}
      </div>
      {notice && <span role="status">{notice}</span>}
    </div>
    {failed && <Button size="sm" variant="quiet" onClick={() => retry(n => n + 1)}>Couldn’t load the full note. Retry</Button>}
    <div tabIndex={0} ref={body} className="ev-reader-text" dir="auto">
      {loading ? !failed && <span role="status">Loading note…</span> : lines.map((line, i) =>
        <div className="ev-passage" key={i} data-active={i === active}>
          {line.at !== null && rec.hasAudio && <Button variant="quiet" size="sm" onClick={() => void player.toggle(track, line.at ?? 0)}>{clock(line.at)}</Button>}
          <span>{parts[i].map((part, j) => part.hit ? <mark key={j} className="ev-hl" data-current={match++ === hit}>{part.text}</mark> : part.text)}</span>
        </div>)}
    </div>
    {status && status !== 'loading' && status !== 'failed' &&
      <Button size="sm" variant="quiet" icon={ChevronsDown} onClick={() => { minimized.current = true; onBack(); }}>Keep player in history</Button>}
  </dialog>;
}
