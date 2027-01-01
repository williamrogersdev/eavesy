import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Archive,
  ChevronLeft,
  CornerDownLeft,
  File as FileIcon,
  FileAudio,
  FileCode,
  FileText,
  Film,
  Folder,
  Image as ImageIcon,
  ImageOff,
  Link2,
  Package,
  Plus,
  Search,
  Text,
  Ticket as TicketIcon,
  X,
} from 'lucide-react';
import { Kbd } from '@/components/launcher/ui/kbd';
import { Segmented } from '@/components/launcher/ui/segmented';
import { Button } from '@/components/launcher/ui/button';
import { IconButton } from '@/components/launcher/ui/icon-button';
import { captureThumbnailUrl, errMsg, getSettings, showLauncher } from '@/lib/desktop/bridge';
import { prettyAccel } from '@/lib/launcher/accel';
import { ON_LINUX } from '@/lib/launcher/platform';
import {
  clock,
  dayLabel,
  downloadFacts,
  downloadKindLabel,
  facts,
  groupByDay,
  keep,
  nextView,
  pasteLabel,
  clipGroups,
  size,
  step,
  when,
  type Clip,
  type ClipDetail,
  type ClipKind,
  type DownloadDetail,
  type DownloadKind,
  type DownloadRow,
  type Shot,
  type View,
} from './clipboard-model';
import { invoke, tauri, useEvent } from './marking';
import './styles.css';
import { AS_TYPED } from '@/lib/as-typed';
import { type AttachItem, useTicketPick } from '@/lib/api/tickets';

if (import.meta.env.DEV) {
  const { installDevMock } = await import('./dev-mock');
  installDevMock();
}

document.documentElement.style.background = 'transparent';
document.body.style.background = 'transparent';

/** Screenshots across the grid; the arrow keys count in these. */
const COLUMNS = 3;
const SHOT_LIMIT = 90;
/** A pause in typing this long is worth a search. */
const SEARCH_AFTER_MS = 80;
const DRAG_THRESHOLD_PX = 5;
const VIEWS: { value: View; label: string }[] = [
  { value: 'clipboard', label: 'Clipboard' },
  { value: 'screenshots', label: 'Screenshots' },
  { value: 'downloads', label: 'Downloads' },
];
const VIEW_LABEL: Record<View, string> = {
  clipboard: 'Clipboard',
  screenshots: 'Screenshots',
  downloads: 'Downloads',
};
const KIND_ICON: Record<ClipKind, typeof Text> = { text: Text, link: Link2, image: ImageIcon, file: FileIcon };
const DOWNLOAD_ICON: Record<DownloadKind, typeof FileIcon> = {
  image: ImageIcon,
  video: Film,
  audio: FileAudio,
  pdf: FileText,
  archive: Archive,
  document: FileText,
  text: FileCode,
  app: Package,
  folder: Folder,
  file: FileIcon,
};

const isView = (value: unknown): value is View =>
  value === 'clipboard' || value === 'screenshots' || value === 'downloads';

const startView = (): View => {
  const param = new URLSearchParams(window.location.search).get('view');
  return isView(param) ? param : 'clipboard';
};

/**
 * A screenshot's thumbnail. It loads once its tile scrolls into view, so a
 * long grid doesn't ask for every picture at once. One that couldn't load
 * says so, and is tried again the next time the panel opens (`attempt`).
 */
function Thumb({ id, attempt }: { id: string; attempt: number }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [seen, setSeen] = useState(false);
  const tile = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const node = tile.current;
    if (!node || seen) return;
    if (typeof IntersectionObserver === 'undefined') { setSeen(true); return; }
    const watch = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setSeen(true); }, { rootMargin: '200px' });
    watch.observe(node);
    return () => watch.disconnect();
  }, [seen]);
  useEffect(() => {
    if (!seen || src) return;
    let live = true;
    setFailed(false);
    void captureThumbnailUrl(id).then((url) => { if (live) setSrc(url); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [id, seen, src, attempt]);
  if (src) return <img src={src} alt="" decoding="async" draggable={false} onError={() => { setSrc(null); setFailed(true); }} />;
  return <span ref={tile} className="ev-clip-wait" data-failed={failed || undefined} aria-hidden>{failed && <ImageOff size={18} strokeWidth={1.75} />}</span>;
}

/** The panel behind ⌥⇧V, ⌥⇧S and ⌥⇧D (clipboard.rs): what you copied, your screenshots, and your downloads. */
function ClipboardPanel() {
  const [view, setView] = useState<View>(startView);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<number[]>([]);
  const [format, setFormat] = useState('plain');
  const [reading, setReading] = useState(false);
  const toggle = (id: number) => setPicked(ids => ids.includes(id) ? ids.filter(n => n !== id) : ids.length < 30 ? [...ids, id] : ids);
  const [clips, setClips] = useState<Clip[]>([]);
  const [shots, setShots] = useState<Shot[]>([]);
  const [downloads, setDownloads] = useState<DownloadRow[]>([]);
  const [downloadsError, setDownloadsError] = useState<string | null>(null);
  const [clipId, setClipId] = useState<number | null>(null);
  const [shotId, setShotId] = useState<string | null>(null);
  const [downloadPath, setDownloadPath] = useState<string | null>(null);
  const [detail, setDetail] = useState<ClipDetail | null>(null);
  const [downloadDetail, setDownloadDetail] = useState<DownloadDetail | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [keeping, setKeeping] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Counts the times the panel opened: thumbnails that failed try again.
  const [opens, setOpens] = useState(0);
  const [keys, setKeys] = useState({ clipboard: '⌥⇧V', screenshots: '⌥⇧S', downloads: '⌥⇧D' });
  const input = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const asked = useRef(0);
  // Set when the panel opens: the next load selects the newest item.
  const fresh = useRef(true);
  const selection = useRef({ clipId, shotId, downloadPath, clips, shots, downloads });
  selection.current = { clipId, shotId, downloadPath, clips, shots, downloads };

  const load = useCallback((words: string) => {
    const turn = ++asked.current;
    const top = fresh.current;
    const current = () => turn === asked.current;
    // Each view fills in as its own answer arrives: a slow Downloads folder must not hold up the clipboard.
    const clipsIn = (invoke('clipboard_list', { query: words }) as Promise<{ items: Clip[] } | null>).then((listing) => {
      if (!current()) return;
      const before = selection.current;
      const next = listing?.items ?? [];
      setClips(next);
      setClipId(top ? next[0]?.id ?? null : keep(next.map((clip) => clip.id), before.clipId, before.clips.findIndex((clip) => clip.id === before.clipId)) as number | null);
    });
    const shotsIn = (invoke('list_recordings', { offset: 0, limit: SHOT_LIMIT, query: words, filter: 'screens' }) as Promise<{ items: { id: string; title: string; started_at_ms: number }[] } | null>).then((history) => {
      if (!current()) return;
      const before = selection.current;
      const next = (history?.items ?? []).map((row) => ({ id: row.id, title: row.title, atMs: row.started_at_ms }));
      setShots(next);
      setShotId(top ? next[0]?.id ?? null : keep(next.map((shot) => shot.id), before.shotId, before.shots.findIndex((shot) => shot.id === before.shotId)) as string | null);
    });
    const downloadsIn = (invoke('downloads_list', { query: words }) as Promise<{ items: DownloadRow[] } | null>)
      .then((listing) => ({ items: listing?.items ?? [], error: null as string | null }), (error: unknown) => ({ items: [] as DownloadRow[], error: errMsg(error) }))
      .then(({ items: next, error }) => {
        if (!current()) return;
        const before = selection.current;
        setDownloads(next);
        setDownloadsError(error);
        setDownloadPath(top ? next[0]?.path ?? null : keep(next.map((item) => item.path), before.downloadPath, before.downloads.findIndex((item) => item.path === before.downloadPath)) as string | null);
      });
    // One that failed says so, and the others are still there to use.
    void Promise.allSettled([clipsIn, shotsIn, downloadsIn]).then((views) => {
      if (!current()) return;
      fresh.current = false;
      setLoaded(true);
      const failed = views.find((view) => view.status === 'rejected');
      setNotice(failed ? errMsg(failed.reason) : null);
    });
  }, []);

  useEffect(() => {
    if (!query) { load(query); return; }
    const id = window.setTimeout(() => load(query), SEARCH_AFTER_MS);
    return () => window.clearTimeout(id);
  }, [load, query]);
  // Out of sight there is nobody to show a new copy to: remember it, and look when the panel is back.
  const stale = useRef(false);
  const refresh = () => {
    if (document.visibilityState === 'hidden') { stale.current = true; return; }
    setNow(Date.now());
    load(query);
  };
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || !stale.current) return;
      stale.current = false;
      latest.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);
  // Refresh Downloads when switching to it so files that just finished downloading appear immediately.
  useEffect(() => { if (view === 'downloads' && loaded) load(query); }, [view]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    input.current?.focus();
    void getSettings().then((settings) => {
      if (!settings) return;
      setKeeping(settings.clipboard_history ?? true);
      setKeys({
        clipboard: settings.clipboard_hotkey ? prettyAccel(settings.clipboard_hotkey) : '⌥⇧V',
        screenshots: settings.screenshots_hotkey ? prettyAccel(settings.screenshots_hotkey) : '⌥⇧S',
        downloads: settings.downloads_hotkey ? prettyAccel(settings.downloads_hotkey) : '⌥⇧D',
      });
    }).catch(() => {});
  }, []);

  useEvent('clipboard:opened', (payload) => {
    const opened = payload as { view?: View; target?: string | null; fresh?: boolean } | null;
    if (isView(opened?.view)) setView(opened.view);
    setTarget(opened?.target ?? null);
    setNow(Date.now());
    void getSettings().then((settings) => {
      if (!settings) return;
      setKeeping(settings.clipboard_history ?? true);
      setKeys({
        clipboard: settings.clipboard_hotkey ? prettyAccel(settings.clipboard_hotkey) : '⌥⇧V',
        screenshots: settings.screenshots_hotkey ? prettyAccel(settings.screenshots_hotkey) : '⌥⇧S',
        downloads: settings.downloads_hotkey ? prettyAccel(settings.downloads_hotkey) : '⌥⇧D',
      });
    }).catch(() => {});
    if (opened?.fresh) {
      setAttaching(null);
      setPicked([]);
      setFormat('plain');
      setOpens((count) => count + 1);
      fresh.current = true;
      body.current?.querySelectorAll('.ev-clip-scroll').forEach((pane) => { pane.scrollTop = 0; });
      stale.current = false;
      if (query) setQuery(''); else load('');
    }
    input.current?.focus();
    input.current?.select();
  }, () => void invoke('clipboard_ready').catch(() => {}));
  // ↑ The panel is built on first use and shown once this listener is in.
  // The shortcut again: its own view closes the panel, another view switches to it.
  useEvent('clipboard:shortcut', (payload) => {
    if (payload === view) void invoke('hide_clipboard'); else if (isView(payload)) setView(payload);
  });
  useEvent('clipboard:changed', refresh);
  useEvent('recordings:updated', refresh);

  // The preview follows the selection.
  useEffect(() => {
    if (clipId === null) { setDetail(null); return; }
    let live = true;
    void (invoke('clipboard_item', { id: clipId }) as Promise<ClipDetail | null>)
      .then((item) => { if (live) setDetail(item ?? null); })
      .catch(() => { if (live) setDetail(null); });
    return () => { live = false; };
  }, [clipId]);

  useEffect(() => {
    if (view !== 'downloads' || downloadPath === null) { setDownloadDetail(null); return; }
    let live = true;
    void (invoke('download_item', { path: downloadPath }) as Promise<DownloadDetail | null>)
      .then((item) => { if (live) setDownloadDetail(item ?? null); })
      .catch(() => { if (live) setDownloadDetail(null); });
    return () => { live = false; };
  }, [downloadPath, view]);

  useEffect(() => {
    body.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [clipId, shotId, downloadPath, view]);

  const chosen = view === 'clipboard' ? picked.length > 0 || clipId !== null : view === 'screenshots' ? shotId !== null : downloadPath !== null;
  // `id` is the item just double-clicked; without it, the selected one.
  const use = useCallback((paste: boolean, id?: number | string) => {
    const clip = typeof id === 'number' ? id : selection.current.clipId;
    const shot = typeof id === 'string' ? id : selection.current.shotId;
    const download = typeof id === 'string' ? id : selection.current.downloadPath;
    if (view === 'clipboard' && picked.length && id === undefined) {
      void invoke('clipboard_combine', { ids: picked, paste, format }).then(() => setPicked([])).catch(error => setNotice(errMsg(error)));
      return;
    }
    const sent = view === 'clipboard'
      ? clip === null ? null : invoke('clipboard_use', { id: clip, paste })
      : view === 'screenshots'
        ? shot === null ? null : invoke('clipboard_use_capture', { id: shot, paste })
        : download === null ? null : invoke('clipboard_use_download', { path: download, paste });
    void sent?.catch((error) => setNotice(errMsg(error)));
  }, [view, format, picked]);

  // What is being put on a ticket: its picker covers the panel until it is done or dismissed.
  const [attaching, setAttaching] = useState<AttachItem | null>(null);
  const [addedTo, setAddedTo] = useState<string | null>(null);
  const canAttach = view === 'screenshots' ? shotId !== null : view === 'clipboard' && !picked.length && clips.some((clip) => clip.id === clipId && clip.kind !== 'file');
  const attach = useCallback(() => {
    const { clipId: clip, shotId: shot, clips: clipRows, shots: shotRows } = selection.current;
    setAddedTo(null);
    if (view === 'screenshots') {
      const row = shotRows.find((one) => one.id === shot);
      if (row) setAttaching({ title: row.title, id: async () => String(await invoke('capture_library_id', { id: row.id })) });
    } else {
      const row = clipRows.find((one) => one.id === clip);
      if (row) setAttaching({ title: row.kind === 'image' ? 'Copied image' : row.title, id: async () => String(await invoke('clipboard_save', { id: row.id })) });
    }
  }, [view]);
  const detach = useCallback(() => { setAttaching(null); input.current?.focus(); }, []);
  useEffect(() => {
    if (addedTo === null) return;
    const timer = window.setTimeout(() => setAddedTo(null), 6000);
    return () => window.clearTimeout(timer);
  }, [addedTo]);

  const [removed, setRemoved] = useState<number | null>(null);
  useEffect(() => {
    if (removed === null) return;
    const timer = window.setTimeout(() => setRemoved(null), 9500);
    return () => window.clearTimeout(timer);
  }, [removed]);
  const undo = useCallback(() => {
    if (removed === null) return;
    setRemoved(null);
    void invoke('clipboard_restore', { id: removed }).then(() => latest.current(), error => setNotice(errMsg(error)));
  }, [removed]);
  const remove = useCallback(() => {
    const { clipId: clip, clips: rows } = selection.current;
    if (view !== 'clipboard' || clip === null) return;
    // The row goes at once and the selection moves to what took its place, so a second ⌘⌫ never lands on a row that is already going.
    const left = rows.filter((row) => row.id !== clip);
    const next = keep(left.map((row) => row.id), null, rows.findIndex((row) => row.id === clip)) as number | null;
    selection.current = { ...selection.current, clips: left, clipId: next };
    setPicked(ids => ids.filter(id => id !== clip));
    setClips(left);
    setClipId(next);
    // If it couldn't be removed, the row comes back and the reason stays up.
    void invoke('clipboard_delete', { id: clip }).then(() => { setRemoved(clip); latest.current(); }, (error) => { setClips(rows); setClipId(clip); setNotice(errMsg(error)); });
  }, [view]);

  /**
   * Starts a native OS file drag once the pointer moves past a tiny threshold,
   * so clicking still selects and double-clicking still pastes while dragging
   * drops the file directly into any app on this Mac.
   */
  const beginDrag = useCallback((event: React.MouseEvent, trigger: () => Promise<unknown>) => {
    event.preventDefault();
    if (event.button !== 0) return;
    const startX = event.clientX;
    const startY = event.clientY;
    let fired = false;
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      window.removeEventListener('blur', cleanup);
    };
    const onMove = (move: MouseEvent) => {
      if (fired || (move.buttons & 1) === 0) return;
      if (Math.hypot(move.clientX - startX, move.clientY - startY) < DRAG_THRESHOLD_PX) return;
      fired = true;
      cleanup();
      void trigger().catch((error) => setNotice(errMsg(error)));
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
    window.addEventListener('blur', cleanup);
  }, []);

  const close = useCallback(() => void invoke('hide_clipboard'), []);
  // The library first: closed after it, this window hands the keyboard to the library, not to the last app.
  const toLibrary = useCallback(() => void showLauncher().then(close, (error: unknown) => setNotice(errMsg(error, 'Couldn’t open your library'))), [close]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || attaching) return;
      // After a click in the preview (to select some of it), typing goes back to the search field.
      if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && document.activeElement !== input.current) input.current?.focus();
      const { clips: clipRows, shots: shotRows, downloads: downloadRows, clipId: clip, shotId: shot, downloadPath: dl } = selection.current;
      if (view === 'clipboard' && removed !== null && !query && (event.metaKey || event.ctrlKey) && event.key === 'z') {
        event.preventDefault();
        undo();
      } else if (view === 'clipboard' && event.shiftKey && event.key === 'Enter' && clip !== null) {
        event.preventDefault();
        toggle(clip);
      } else if (view === 'clipboard' && picked.length && event.key === 'Escape') {
        event.preventDefault();
        setPicked([]);
      } else if (event.key === 't' && (event.metaKey || (ON_LINUX && event.ctrlKey)) && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        if (canAttach) attach();
      } else if (event.key === '1' && (event.metaKey || (ON_LINUX && event.ctrlKey)) && !event.shiftKey && !event.altKey) {
        // The library's own key in the panel. Tab moves between the views here, so the button needs one.
        event.preventDefault();
        toLibrary();
      } else if (event.key === 'Tab') {
        event.preventDefault();
        setView((current) => nextView(current, event.shiftKey));
      } else if (event.key === 'Escape') {
        event.preventDefault();
        if (query) setQuery(''); else void invoke('hide_clipboard');
      } else if (event.key === 'Enter') {
        event.preventDefault();
        use(!(event.metaKey || (ON_LINUX && event.ctrlKey)));
      } else if (event.key === 'c' && (event.metaKey || (ON_LINUX && event.ctrlKey)) && !event.shiftKey && !event.altKey) {
        // ⌘C copies the selected item, unless you selected some of your search to copy.
        const field = input.current;
        if (field && field.selectionStart !== field.selectionEnd) return;
        if (!window.getSelection()?.isCollapsed) return;
        event.preventDefault();
        use(false);
      } else if (event.key === 'Backspace' && (event.metaKey || (ON_LINUX && event.ctrlKey))) {
        // With words in the search field, ⌘⌫ is the field's own: it deletes them, never a row.
        if (query) return;
        event.preventDefault();
        remove();
      } else if (event.key.startsWith('Arrow') && !event.metaKey && !event.altKey) {
        if (view === 'clipboard') {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          const next = step(clipRows.findIndex((row) => row.id === clip), event.key, clipRows.length, 1);
          if (next >= 0) setClipId(clipRows[next].id);
        } else if (view === 'downloads') {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          const next = step(downloadRows.findIndex((row) => row.path === dl), event.key, downloadRows.length, 1);
          if (next >= 0) setDownloadPath(downloadRows[next].path);
        } else {
          // Sideways moves the caret while there are words to move it through.
          if (query && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) return;
          event.preventDefault();
          const next = step(shotRows.findIndex((row) => row.id === shot), event.key, shotRows.length, COLUMNS);
          if (next >= 0) setShotId(shotRows[next].id);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view, query, use, remove, picked, removed, undo, toLibrary, attaching, attach, canAttach]);

  // Clicks pick things without taking the keyboard from the search field.
  const stay = (event: React.MouseEvent) => event.preventDefault();
  const clipImage = detail?.image ? tauri()?.core?.convertFileSrc?.(detail.image) ?? null : null;
  const downloadImage = downloadDetail?.image
    ? downloadDetail.image.startsWith('data:')
      ? downloadDetail.image
      : tauri()?.core?.convertFileSrc?.(downloadDetail.image) ?? null
    : null;
  const searching = query.trim().length > 0;
  const searchPlaceholder = view === 'clipboard'
    ? 'Try “links from Safari today”'
    : view === 'screenshots'
      ? 'Search screenshots'
      : 'Search downloads';
  const searchLabel = view === 'clipboard'
    ? 'Search clipboard history'
    : view === 'screenshots'
      ? 'Search screenshots'
      : 'Search downloads';

  return (
    <div className="ev ev-clip" onMouseDown={(event) => {
      // The search field and the preview's text take their own clicks; anywhere else keeps the keyboard in the field.
      if (attaching || event.target instanceof HTMLInputElement || (event.target instanceof Element && event.target.closest('.ev-clip-content pre'))) return;
      stay(event);
      input.current?.focus();
    }}>
      <header className="ev-clip-top" data-tauri-drag-region>
        <Button variant="ghost" size="sm" icon={ChevronLeft} className="ev-clip-back" title={`Back to your library (${ON_LINUX ? 'Ctrl+1' : '⌘1'})`} onClick={toLibrary}>Library</Button>
        <Search size={16} strokeWidth={1.75} aria-hidden className="ev-clip-search-icon" />
        <input
          {...AS_TYPED}
          ref={input}
          className="ev-clip-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={searchPlaceholder}
          aria-label={searchLabel}
          autoComplete="off"
        />
        <Segmented value={view} onChange={(next) => { setView(next); input.current?.focus(); }} options={VIEWS} size="sm" label="View" />
        <IconButton label="Close" title="Close (esc)" icon={X} onClick={close} />
      </header>

      <div className="ev-clip-body" ref={body}>
        {view === 'clipboard' ? (
          clips.length === 0 ? (
            <Empty
              title={!loaded ? '' : searching ? `Nothing you copied matches “${query.trim()}”` : keeping ? 'Nothing copied yet' : 'Clipboard history is off'}
              hint={!loaded || searching ? '' : keeping ? 'Copy something and it shows up here. It stays on this Mac.' : 'Turn it on in Settings, under General.'}
            />
          ) : (
            <>
              <div className="ev-clip-list ev-clip-scroll" role="listbox" aria-label="Clipboard history">
                {clipGroups(clips, now).map((group) => (
                  <section key={group.rows[0].id}>
                    {group.label && <h2 className="ev-clip-day">{group.label}</h2>}
                    {group.rows.map((clip) => {
                      const Icon = KIND_ICON[clip.kind] ?? Text;
                      const draggable = clip.kind === 'file' || clip.kind === 'image';
                      return (
                        <button
                          key={clip.id}
                          type="button"
                          role="option"
                          aria-selected={clip.id === clipId}
                          tabIndex={-1}
                          className={`ev-clip-row${draggable ? ' ev-clip-draggable' : ''}`}
                          onMouseDown={(event) => draggable ? beginDrag(event, () => invoke('clipboard_drag_clip', { id: clip.id })) : stay(event)}
                          onClick={event => { setClipId(clip.id); if (event.shiftKey) toggle(clip.id); }}
                          onDoubleClick={() => { setClipId(clip.id); use(true, clip.id); }}
                        >
                          <Icon size={16} strokeWidth={1.75} aria-hidden />
                          <span className="ev-clip-row-title">{picked.includes(clip.id) && <strong>{picked.indexOf(clip.id) + 1} · </strong>}{clip.title}</span>
                        </button>
                      );
                    })}
                  </section>
                ))}
              </div>
              <section className="ev-clip-preview" aria-label="Preview">
                {detail && detail.id === clipId && (
                  <>
                    <div className="ev-clip-content ev-clip-scroll" data-kind={detail.kind}>
                      {detail.kind === 'image'
                        ? clipImage ? <img src={clipImage} alt="Copied image" draggable={false} /> : null
                        : <pre>{detail.text}</pre>}
                    </div>
                    <div>
                    <div className="ev-clip-compose">
                      <button className="ev-clip-act" onClick={() => toggle(detail.id)} disabled={!detail.text || (picked.length >= 30 && !picked.includes(detail.id))}>
                        {picked.includes(detail.id) ? 'Remove from selection' : 'Add to paste'} <Kbd keys="⇧↵" />
                      </button>
                      {detail.kind === 'image' && !detail.text && !ON_LINUX &&
                        <button className="ev-clip-act" disabled={reading} onClick={() => {
                          setReading(true);
                          void invoke('clipboard_extract', { id: detail.id }).then(text => {
                            setDetail(current => current?.id === detail.id ? { ...current, text: String(text) } : current);
                          }).catch(error => setNotice(errMsg(error))).finally(() => setReading(false));
                        }}>{reading ? 'Reading…' : 'Extract text'}</button>}
                    </div>
                    {detail.kind === 'image' && detail.text && <div className="ev-clip-ocr ev-clip-scroll">{detail.text}</div>}
                    <dl className="ev-clip-facts">
                      {facts(detail, now).map(([label, value]) => (
                        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                      ))}
                    </dl></div>
                  </>
                )}
              </section>
            </>
          )
        ) : view === 'screenshots' ? (
          shots.length === 0 ? (
            <Empty
              title={!loaded ? '' : searching ? `No screenshot matches “${query.trim()}”` : 'No screenshots yet'}
              hint={!loaded || searching ? '' : 'Screenshots you take on this Mac show up here.'}
            />
          ) : (
            <div className="ev-clip-grid ev-clip-scroll" role="listbox" aria-label="Screenshots">
              {shots.map((shot) => (
                <button
                  key={shot.id}
                  type="button"
                  role="option"
                  aria-selected={shot.id === shotId}
                  aria-label={`${shot.title}, ${when(shot.atMs, now)}`}
                  tabIndex={-1}
                  className="ev-clip-shot ev-clip-draggable"
                  onMouseDown={(event) => beginDrag(event, () => invoke('clipboard_drag_capture', { id: shot.id }))}
                  onClick={() => setShotId(shot.id)}
                  onDoubleClick={() => { setShotId(shot.id); use(true, shot.id); }}
                >
                  <span className="ev-clip-thumb"><Thumb id={shot.id} attempt={opens} /></span>
                  <span className="ev-clip-shot-when">{dayLabel(shot.atMs, now)} · {clock(shot.atMs)}</span>
                </button>
              ))}
            </div>
          )
        ) : downloadsError ? (
          <Empty title="Can’t read Downloads" hint={downloadsError} />
        ) : downloads.length === 0 ? (
          <Empty
            title={!loaded ? '' : searching ? `No download matches “${query.trim()}”` : 'Downloads is empty'}
            hint={!loaded || searching ? '' : 'Files in your Downloads folder show up here, ready to paste or drag into any app.'}
          />
        ) : (
          <>
            <div className="ev-clip-list ev-clip-scroll" role="listbox" aria-label="Downloads">
              {groupByDay(downloads, (item) => item.addedMs, now).map((group) => (
                <section key={group.label}>
                  <h2 className="ev-clip-day">{group.label}</h2>
                  {group.rows.map((item) => {
                    const Icon = DOWNLOAD_ICON[item.kind] ?? FileIcon;
                    return (
                      <button
                        key={item.path}
                        type="button"
                        role="option"
                        aria-selected={item.path === downloadPath}
                        tabIndex={-1}
                        className="ev-clip-row ev-clip-draggable"
                        title={`${item.name} — drag into any app, or press Return to paste`}
                        onMouseDown={(event) => beginDrag(event, () => invoke('clipboard_drag_download', { path: item.path }))}
                        onClick={() => setDownloadPath(item.path)}
                        onDoubleClick={() => { setDownloadPath(item.path); use(true, item.path); }}
                      >
                        <Icon size={16} strokeWidth={1.75} aria-hidden />
                        <span className="ev-clip-row-title">{item.name}</span>
                        {!item.isDir && <span className="ev-clip-row-meta">{size(item.bytes)}</span>}
                      </button>
                    );
                  })}
                </section>
              ))}
            </div>
            <section className="ev-clip-preview" aria-label="Preview">
              {downloadDetail && downloadDetail.path === downloadPath && (
                <>
                  <div
                    className={`ev-clip-content ev-clip-scroll${downloadDetail.text === null ? ' ev-clip-draggable' : ''}`}
                    data-kind={downloadImage ? 'image' : downloadDetail.text !== null ? 'text' : 'file'}
                    onMouseDown={downloadDetail.text === null
                      ? (event) => beginDrag(event, () => invoke('clipboard_drag_download', { path: downloadDetail.path }))
                      : undefined}
                  >
                    {downloadImage ? (
                      <img src={downloadImage} alt={downloadDetail.name} draggable={false} />
                    ) : downloadDetail.text !== null ? (
                      <pre>{downloadDetail.text}{downloadDetail.truncated ? '\n…' : ''}</pre>
                    ) : (
                      <DownloadCard detail={downloadDetail} />
                    )}
                  </div>
                  <dl className="ev-clip-facts">
                    {downloadFacts(downloadDetail, now).map(([label, value]) => (
                      <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                    ))}
                  </dl>
                </>
              )}
            </section>
          </>
        )}
      </div>

      <footer className="ev-clip-foot">
        {view === 'clipboard' && removed !== null ? <button className="ev-clip-act" onClick={undo}>Undo removal {!query && <Kbd keys="⌘Z" />}</button> : notice ? <span className="ev-clip-notice" role="alert">{notice}</span> : addedTo !== null ? <span className="ev-clip-added" role="status">Added to “{addedTo}”</span> : (
          view === 'clipboard' && picked.length ? <div className="ev-clip-compose">
            <button className="ev-clip-act" onClick={() => setPicked([])}>Clear {picked.length} ×</button>
            {['plain', 'markdown', 'formatted'].map(mode => <button key={mode} className="ev-clip-act" aria-pressed={format === mode} onClick={() => setFormat(mode)}>{mode === 'markdown' ? 'Markdown' : mode === 'plain' ? 'Plain text' : 'Formatted'}</button>)}
          </div> : <span className="ev-clip-hints">
            <span><Kbd keys={view === 'screenshots' && !searching ? ['←', '↑', '↓', '→'] : ['↑', '↓']} /> Move</span>
            <span><Kbd keys={['tab']} /> {VIEW_LABEL[nextView(view)]}</span>
            <span><Kbd keys={keys[view]} /> Open anytime</span>
            {view === 'clipboard' && !searching && <span><Kbd keys="⌘⌫" /> Remove</span>}
            {view !== 'clipboard' && <span>Drag to drop</span>}
          </span>
        )}
        <span className="ev-clip-actions">
          {view !== 'downloads' && <button type="button" className="ev-clip-act" disabled={!canAttach} onMouseDown={stay} onClick={attach}>Add to ticket <Kbd keys="⌘T" /></button>}
          <button type="button" className="ev-clip-act" disabled={!chosen} onMouseDown={stay} onClick={() => use(false)}>Copy <Kbd keys="⌘↵" /></button>
          <button type="button" className="ev-clip-act ev-clip-main" disabled={!chosen} onMouseDown={stay} onClick={() => use(true)}>
            {view === 'clipboard' && picked.length ? 'Paste ' + picked.length + ' selected' : pasteLabel(target)} <CornerDownLeft size={13} strokeWidth={2} aria-hidden />
          </button>
        </span>
      </footer>
      {attaching && <TicketPicker item={attaching} onClose={detach} onAdded={(title) => { setAddedTo(title); detach(); }} />}
    </div>
  );
}

/** Which ticket the chosen item goes on. Typing finds an open one or names a new one. */
function TicketPicker({ item, onClose, onAdded }: { item: AttachItem; onClose: () => void; onAdded: (title: string) => void }) {
  const { loading, typed, setTyped, choices, busy, error, pick } = useTicketPick(item, (ticket) => onAdded(ticket.title));
  const [at, setAt] = useState(0);
  const on = Math.min(at, choices.length - 1);
  const onKey = (event: React.KeyboardEvent) => {
    // The panel's own keys would act on the same press: Escape here closes only the picker.
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
    else if (event.key === 'Tab') event.preventDefault();
    else if (event.key === 'Enter' && choices[on]) { event.preventDefault(); void pick(choices[on]); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setAt(Math.max(0, Math.min(choices.length - 1, on + (event.key === 'ArrowDown' ? 1 : -1))));
    }
  };
  return (
    <div className="ev-clip-cover" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="ev-clip-tickets" role="dialog" aria-label="Add to ticket" onKeyDown={onKey}>
        <input {...AS_TYPED} autoFocus className="ev-clip-search" value={typed} onChange={(event) => { setTyped(event.target.value); setAt(0); }} placeholder="Find or name a ticket" aria-label="Find or name a ticket" autoComplete="off" />
        {error && <p className="ev-clip-notice" role="alert">{error}</p>}
        {!loading && choices.length > 0 && (
          <div role="listbox" aria-label="Tickets" aria-busy={busy}>
            {choices.map((choice, index) => (
              <button key={choice.kind === 'open' ? choice.ticket.id : 'new'} type="button" role="option" aria-selected={index === on} tabIndex={-1} disabled={busy} className="ev-clip-row" onMouseDown={(event) => event.preventDefault()} onClick={() => void pick(choice)}>
                {choice.kind === 'open' ? <TicketIcon size={16} strokeWidth={1.75} aria-hidden /> : <Plus size={16} strokeWidth={1.75} aria-hidden />}
                <span className="ev-clip-row-title">{choice.kind === 'open' ? choice.ticket.title : `New ticket “${choice.title}”`}</span>
                {choice.kind === 'open' && choice.ticket.project && <span className="ev-clip-row-meta">{choice.ticket.project}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function DownloadCard({ detail }: { detail: DownloadDetail }) {
  const Icon = DOWNLOAD_ICON[detail.kind] ?? FileIcon;
  return (
    <div className="ev-clip-file-card">
      <span className="ev-clip-file-badge" aria-hidden>
        <Icon size={28} strokeWidth={1.6} />
      </span>
      <p className="ev-clip-file-name">{detail.name}</p>
      <p className="ev-clip-file-meta">
        {downloadKindLabel(detail.kind, detail.ext)}
        {!detail.isDir ? ` · ${size(detail.bytes)}` : ''}
      </p>
      <p className="ev-clip-file-hint">Drag onto any app, or press Return to paste</p>
    </div>
  );
}

function Empty({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="ev-clip-empty">
      <p className="ev-clip-empty-title">{title}</p>
      {hint && <p>{hint}</p>}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><ClipboardPanel /></StrictMode>);
