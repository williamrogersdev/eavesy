'use client';

import {
  AlertTriangle,
  AppWindow,
  AudioLines,
  AudioWaveform,
  Camera,
  ClipboardList,
  EyeOff,
  FolderDown,
  Images,
  Layers,
  Mic,
  Radio,
  RotateCcw,
  ScanText,
  Search,
  StickyNote,
  TextCursorInput,
  Video,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, IconButton, Kbd, Select, StatusDisc } from '@/components/launcher/ui';
import {
  checkAllHotkeys,
  checkHotkey,
  shortcutErrors,
  saveAppShortcut,
  type AppShortcuts,
  testShortcut,
  errMsg,
  fnStatus,
  getHotkeyDefaults,
  getSettings,
  isDesktop,
  isHotkeyError,
  onFnChord,
  onFnTap,
  openKeyboardSettings,
  openPrivacySettings,
  relaunchApp,
  releaseSystemShortcut,
  requestAccessibility,
  requestInputMonitoring,
  resetAllHotkeys,
  setHotkey,
  suspendHotkeys,
  type FnStatus,
  type HotkeyAction,
  type HotkeyBindings,
  type HotkeyConflict,
} from '@/lib/desktop/bridge';
import {
  FN,
  SHORTCUT_LABELS,
  acceleratorFromEvent,
  fnChordFromEvent,
  heldCaps,
  hotkeyErrorText,
  isFnChord,
  keyCaps,
  keysText,
  mayBeFnChord,
  shortConflictLabel,
  type HeldModifiers,
} from './shortcut-keys';
import { AS_TYPED } from '@/lib/as-typed';

export { SHORTCUT_LABELS, talkHint } from './shortcut-keys';

const FALLBACK_DEFAULTS: HotkeyBindings = {
  toggle: 'Cmd+Shift+Space',
  spotlight: 'Cmd+Space',
  dictation: 'Cmd+Shift+D',
  assistant: 'Alt+Shift+Space',
  screen: 'Alt+Shift+R',
  control: 'Alt+Shift+H',
  clipboard: 'Alt+Shift+V',
  screenshots: 'Alt+Shift+S',
  downloads: 'Alt+Shift+D',
  fill: 'Alt+Shift+F',
  note: 'Alt+Shift+N',
  overview: 'Alt+Shift+O',
  screen_context: 'Alt+Shift+C',
  screenshot: 'Alt+Shift+4',
  meeting: 'Alt+Shift+M',
  voice_note: 'Alt+Shift+A',
  paste_last: 'Alt+Shift+P',
  undo_last: 'Ctrl+Alt+Shift+Z',
};

const NOTHING_HELD: HeldModifiers = { meta: false, ctrl: false, alt: false, shift: false };
const FN_CHORD_GRACE_MS = 150;

export type Shortcuts = {
  bindings: HotkeyBindings | null;
  defaults: HotkeyBindings;
  failures: Partial<Record<HotkeyAction, string>>;
  saved: Partial<Record<HotkeyAction, HotkeyConflict | null>>;
  fn: FnStatus | null;
  recording: HotkeyAction | null;
  fnArmed: boolean;
  startRecording: (action: HotkeyAction) => Promise<void>;
  stopRecording: () => Promise<void>;
  reload: () => Promise<void>;
  recheckFn: () => Promise<void>;
  changed: () => void;
};

function fnReady(fn: FnStatus | null): boolean {
  return !fn || (fn.input_monitoring && fn.globe_action === 'do_nothing');
}

export function useShortcuts(onChanged?: () => void): Shortcuts {
  const [bindings, setBindings] = useState<HotkeyBindings | null>(null);
  const [defaults, setDefaults] = useState<HotkeyBindings>(FALLBACK_DEFAULTS);
  const [saved, setSaved] = useState<Partial<Record<HotkeyAction, HotkeyConflict | null>>>({});
  const [failures, setFailures] = useState<Shortcuts['failures']>({});
  const savedCheck = useRef(0);
  const [fn, setFn] = useState<FnStatus | null>(null);
  const [recording, setRecording] = useState<HotkeyAction | null>(null);
  const [fnArmed, setFnArmed] = useState(false);
  const recordingRef = useRef<HotkeyAction | null>(null);
  const bindingsRef = useRef<HotkeyBindings | null>(null);
  const fnRef = useRef<FnStatus | null>(null);
  const changedRef = useRef(onChanged);
  useEffect(() => { changedRef.current = onChanged; }, [onChanged]);

  const reload = useCallback(async () => {
    const settings = await getSettings().catch(() => null);
    const next: HotkeyBindings = settings
      ? {
          toggle: settings.toggle_hotkey ?? '',
          spotlight: settings.spotlight_hotkey ?? FALLBACK_DEFAULTS.spotlight,
          dictation: settings.dictation_hotkey ?? '',
          assistant: settings.assistant_hotkey ?? '',
          screen: settings.screen_hotkey ?? '',
          control: settings.control_hotkey ?? '',
          clipboard: settings.clipboard_hotkey ?? '',
          screenshots: settings.screenshots_hotkey ?? '',
          downloads: settings.downloads_hotkey ?? '',
          fill: settings.fill_hotkey ?? '',
          note: settings.note_hotkey ?? '',
          overview: settings.overview_hotkey ?? '',
          screen_context: settings.screen_context_hotkey ?? '',
          screenshot: settings.screenshot_hotkey ?? '',
          meeting: settings.meeting_hotkey ?? '',
          voice_note: settings.voice_note_hotkey ?? '',
          paste_last: settings.paste_last_hotkey ?? '',
          undo_last: settings.undo_last_hotkey ?? '',
        }
      : FALLBACK_DEFAULTS;
    bindingsRef.current = next;
    setBindings(next);
    const check = ++savedCheck.current;
    setSaved({});
    void shortcutErrors().then((errors) => {
      if (check === savedCheck.current) setFailures(errors);
    });
    void checkAllHotkeys().then((conflicts) => {
      if (check === savedCheck.current) setSaved(conflicts);
    });
  }, []);

  const recheckFn = useCallback(async () => {
    const next = await fnStatus();
    const before = fnRef.current;
    fnRef.current = next;
    setFn(next);
    const all = bindingsRef.current ? Object.values(bindingsRef.current) : [];
    const loneFnReady = all.includes(FN) && next?.input_monitoring && before && !before.input_monitoring;
    const chordReady = all.some(isFnChord) && next?.accessibility && before && before.accessibility === false;
    if ((loneFnReady || chordReady) && !recordingRef.current) {
      await suspendHotkeys(false).catch(() => {});
    }
  }, []);

  useEffect(() => {
    void reload();
    void getHotkeyDefaults().then((next) => { if (next?.toggle !== undefined) setDefaults(next); }).catch(() => {});
    void recheckFn();
    const onFocus = () => { void recheckFn(); };
    const onVisible = () => { if (document.visibilityState === 'visible') void recheckFn(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      if (recordingRef.current) void suspendHotkeys(false).catch(() => {});
    };
  }, [reload, recheckFn]);

  const startRecording = useCallback(async (action: HotkeyAction) => {
    recordingRef.current = action;
    setRecording(action);
    setFnArmed(false);
    setFnArmed(await suspendHotkeys(true).catch(() => false));
  }, []);

  const stopRecording = useCallback(async () => {
    if (!recordingRef.current) return;
    recordingRef.current = null;
    setRecording(null);
    await suspendHotkeys(false).catch(() => {});
  }, []);

  const changed = useCallback(() => changedRef.current?.(), []);

  return { bindings, defaults, saved, failures, fn, recording, fnArmed, startRecording, stopRecording, reload, recheckFn, changed };
}

type Notice =
  | { kind: 'error'; text: string }
  /** `keys`: the binding it is about, so saving those keys doesn't clear it. */
  | { kind: 'info'; text: string; keys: string }
  | { kind: 'conflict'; accelerator: string; conflict: HotkeyConflict }
  | { kind: 'taken'; accelerator: string; by: HotkeyAction };

/**
 * Compact keybinding row:
 * [Icon] Command name ··· [hover Clear / Reset] [⌘ Space | Add Hotkey]
 */
export function ShortcutRow({
  shortcuts,
  action,
  label = SHORTCUT_LABELS[action],
  hint,
  tooltip,
  icon: Icon,
}: {
  shortcuts: Shortcuts;
  action: HotkeyAction;
  label?: string;
  hint?: ReactNode;
  tooltip?: string;
  icon?: LucideIcon;
}) {
  const desktop = isDesktop();
  const value = shortcuts.bindings?.[action] ?? '';
  const fallback = shortcuts.defaults[action];
  const recording = shortcuts.recording === action;
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [held, setHeld] = useState<HeldModifiers>(NOTHING_HELD);
  const [noticeFor, setNoticeFor] = useState(value);
  if (noticeFor !== value) {
    setNoticeFor(value);
    if (!(notice?.kind === 'info' && notice.keys === value)) setNotice(null);
  }
  const rowRef = useRef<HTMLDivElement>(null);
  const fnArmedRef = useRef(shortcuts.fnArmed);
  const { reload, recheckFn, changed, startRecording, stopRecording } = shortcuts;

  const fail = useCallback((error: unknown, accelerator: string) => {
    if (isHotkeyError(error) && error.kind === 'taken' && error.by !== 'other') {
      setNotice({ kind: 'taken', accelerator, by: error.by });
    } else if (isHotkeyError(error) && error.kind === 'needsModifier' && !fnArmedRef.current && /^([A-Z0-9]|Space)$/.test(accelerator)) {
      setNotice({ kind: 'error', text: `${hotkeyErrorText(error, accelerator)} Holding fn needs Input Monitoring.` });
    } else {
      setNotice({ kind: 'error', text: isHotkeyError(error) ? hotkeyErrorText(error, accelerator) : errMsg(error, 'Couldn’t change shortcut.') });
    }
  }, []);

  const commit = useCallback(async (accelerator: string, swap = false) => {
    setBusy(true);
    try {
      await setHotkey(action, accelerator, swap);
      setNotice(null);
      await reload();
      if (accelerator === FN) await recheckFn();
      changed();
    } catch (error) {
      fail(error, accelerator);
    } finally {
      setBusy(false);
    }
  }, [action, reload, recheckFn, changed, fail]);

  /** Turns off the macOS shortcut on `accelerator`, then saves it as this action's. */
  const takeFromMacos = useCallback(async (accelerator: string) => {
    setBusy(true);
    let next: Notice | null;
    try {
      const released = await releaseSystemShortcut(action, accelerator);
      next = released && !released.appliedNow
        ? { kind: 'info', keys: accelerator, text: `macOS’s ${released.name} shortcut is off. Eavesy gets ${keysText(accelerator)} after you next log in.` }
        : null;
      changed();
    } catch (error) {
      next = { kind: 'error', text: errMsg(error, 'Couldn’t turn off the macOS shortcut.') };
    }
    await reload().catch(() => {});
    setNotice(next);
    setBusy(false);
  }, [action, reload, changed]);

  const propose = useCallback(async (accelerator: string) => {
    setNotice(null);
    setBusy(true);
    try {
      const conflict = await checkHotkey(action, accelerator);
      if (conflict) setNotice({ kind: 'conflict', accelerator, conflict });
      else await commit(accelerator);
    } catch (error) {
      fail(error, accelerator);
    } finally {
      setBusy(false);
    }
  }, [action, commit, fail]);

  const record = useCallback(() => {
    setNotice(null);
    setHeld(NOTHING_HELD);
    void startRecording(action);
  }, [action, startRecording]);

  const cancel = useCallback(() => {
    setHeld(NOTHING_HELD);
    void stopRecording();
  }, [stopRecording]);

  const proposeRef = useRef(propose);
  const cancelRef = useRef(cancel);
  const stopRef = useRef(stopRecording);
  const captureRef = useRef<(accelerator: string) => void>(() => {});
  useEffect(() => {
    proposeRef.current = propose;
    cancelRef.current = cancel;
    stopRef.current = stopRecording;
    fnArmedRef.current = shortcuts.fnArmed;
  }, [propose, cancel, stopRecording, shortcuts.fnArmed]);

  useEffect(() => {
    if (!recording) return;
    let consumed = false;
    const capture = async (accelerator: string) => {
      if (consumed) return;
      consumed = true;
      setHeld(NOTHING_HELD);
      await stopRef.current().catch(() => {});
      await proposeRef.current(accelerator);
    };
    captureRef.current = (accelerator) => { void capture(accelerator); };
    let fnDown = false;
    let chorded = false;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const settle = () => { if (pending) clearTimeout(pending); pending = null; };
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setHeld({ meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey });
      if (e.key === 'Fn') { fnDown = true; chorded = false; return; }
      if (e.repeat) return;
      if (fnDown) {
        chorded = true;
        const chord = fnChordFromEvent(e);
        if (chord) { settle(); void capture(chord); return; }
      }
      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) { cancelRef.current(); return; }
      const accelerator = acceleratorFromEvent(e);
      if (!accelerator) return;
      settle();
      if (fnArmedRef.current && mayBeFnChord(e)) {
        pending = setTimeout(() => { pending = null; void capture(accelerator); }, FN_CHORD_GRACE_MS);
        return;
      }
      void capture(accelerator);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setHeld({ meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey });
      if (e.key === 'Fn') {
        if (fnDown && !chorded) void capture(FN);
        fnDown = false;
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!rowRef.current?.contains(e.target as Node)) cancelRef.current();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    const unlisten: (() => void)[] = [];
    let gone = false;
    const keep = (stop: () => void) => { if (gone) stop(); else unlisten.push(stop); };
    void onFnTap(() => { void capture(FN); }).then(keep);
    void onFnChord((accelerator) => { settle(); void capture(accelerator); }).then(keep);
    return () => {
      gone = true;
      settle();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      unlisten.forEach((stop) => stop());
      captureRef.current = () => {};
    };
  }, [recording]);

  const [testing, setTesting] = useState(false);
  const test = async () => {
    setTesting(true);
    setBusy(true);
    setNotice(null);
    try {
      const received = await testShortcut(action);
      setNotice(received
        ? { kind: 'info', keys: value, text: `Eavesy received ${keysText(value)}. The action didn’t run.` }
        : { kind: 'error', text: 'Test ended without a press. Keep Settings open and try again or choose another shortcut.' });
    } catch {
      setNotice({ kind: 'error', text: 'Couldn’t start the shortcut test.' });
    } finally {
      setTesting(false);
      setBusy(false);
    }
  };

  const conflictKeys = notice?.kind === 'conflict' || notice?.kind === 'taken' ? notice.accelerator : '';
  const [suggestion, setSuggestion] = useState('');
  useEffect(() => {
    let cancelled = false;
    setSuggestion('');
    if (!conflictKeys) return;
    const key = conflictKeys.split('+').pop();
    const choices = [fallback, `Alt+Shift+${key}`, `Ctrl+Alt+${key}`, `Cmd+Alt+Shift+${key}`];
    void (async () => {
      for (const choice of new Set(choices)) {
        if (cancelled) return;
        if (!choice || choice === conflictKeys || choice === value) continue;
        try {
          if (await checkHotkey(action, choice) === null) {
            if (!cancelled) setSuggestion(choice);
            return;
          }
        } catch { /* Already assigned or invalid. */ }
      }
    })();
    return () => { cancelled = true; };
  }, [action, conflictKeys, fallback, value]);

  const liveCaps = heldCaps(held);
  const savedConflict = value ? shortcuts.saved[action] ?? null : null;
  const isCustom = value !== fallback;
  const allowFn = action === 'toggle' || action === 'dictation' || action === 'assistant';

  return (
    <div ref={rowRef} className="ev-kb-row" data-recording={recording || undefined}>
      <div className="ev-kb-main">
        <div className="ev-kb-name-col" title={tooltip}>
          {Icon ? (
            <span className="ev-kb-icon" aria-hidden>
              <Icon size={14} strokeWidth={1.85} />
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="ev-kb-title-line">
              <span className="ev-kb-label">{label}</span>
              {savedConflict && !notice && !recording ? (
                <button
                  type="button"
                  className="ev-kb-conflict-badge"
                  title={`${keysText(value)} is also ${shortConflictLabel(savedConflict)}. Click to choose what to do.`}
                  disabled={busy}
                  onClick={() => setNotice({ kind: 'conflict', accelerator: value, conflict: savedConflict })}
                >
                  <AlertTriangle size={11} strokeWidth={2.2} aria-hidden />
                  <span>{shortConflictLabel(savedConflict)}</span>
                </button>
              ) : null}
            </div>
            {hint ? <p className="ev-set-hint">{hint}</p> : null}
          </div>
        </div>

        <div className="ev-kb-right">
          <div className="ev-kb-tools" data-visible={(isCustom && !recording) || undefined}>
            {value && !recording && desktop ? (
              <Button variant="quiet" size="sm" disabled={busy || !!shortcuts.recording} onClick={() => void test()}>Test</Button>
            ) : null}
            {isCustom && !recording ? (
              <IconButton
                label={`Reset ${label} to ${keysText(fallback)}`}
                icon={RotateCcw}
                size={24}
                disabled={!desktop || busy}
                onClick={() => { void propose(fallback); }}
              />
            ) : null}
            {value && !recording ? (
              <IconButton
                label={`Clear ${label}`}
                icon={X}
                size={24}
                disabled={!desktop || busy}
                onClick={() => { void commit(''); }}
              />
            ) : null}
          </div>

          <button
            type="button"
            className="ev-kb-pill"
            data-recording={recording || undefined}
            data-empty={(!value && !recording) || undefined}
            disabled={!desktop || busy}
            aria-label={
              recording
                ? `Recording hotkey for ${label}`
                : `Change ${label} hotkey (${value ? keysText(value) : 'Add Hotkey'})`
            }
            onClick={() => (recording ? cancel() : record())}
          >
            {recording ? (
              liveCaps.length ? (
                <Kbd keys={liveCaps} size="sm" />
              ) : (
                <span className="ev-kb-recording-text">Press keys…</span>
              )
            ) : value ? (
              <Kbd keys={keyCaps(value)} size="sm" />
            ) : (
              <span className="ev-kb-add">Add Hotkey</span>
            )}
          </button>
        </div>
      </div>

      {recording ? (
        <div className="ev-kb-inline-bar">
          <span>Press key combo · Esc to cancel</span>
          {allowFn && !shortcuts.fnArmed && desktop ? (
            <button type="button" className="ev-link" onClick={() => captureRef.current(FN)}>Use fn</button>
          ) : null}
        </div>
      ) : null}

      {testing ? (
        <div className="ev-kb-inline-bar" role="status">
          Press {keysText(value)} here or in another app within 10 seconds. Keep Settings open. Eavesy skips this action once.
        </div>
      ) : null}
      {!recording && !testing && shortcuts.failures[action] ? (
        <div className="ev-kb-inline-bar" data-tone="error" role="alert">{shortcuts.failures[action]}</div>
      ) : null}
      {suggestion && conflictKeys ? (
        <div className="ev-kb-inline-bar">
          <span>Suggested alternative with no known conflict</span>
          <Button variant="quiet" size="sm" disabled={busy} onClick={() => void propose(suggestion)}>Use {keysText(suggestion)}</Button>
        </div>
      ) : null}
      {notice?.kind === 'info' ? (
        <div className="ev-kb-inline-bar" data-tone="warn" role="status">
          <span>{notice.text}</span>
          <button type="button" className="ev-link" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      ) : null}

      {notice?.kind === 'error' ? (
        <div className="ev-kb-inline-bar" data-tone="error" role="alert">
          <span>{notice.text}</span>
          <button type="button" className="ev-link" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      ) : null}

      {notice?.kind === 'taken' ? (
        <div className="ev-kb-inline-bar" data-tone="warn" role="alert">
          <span>Used by <strong>{SHORTCUT_LABELS[notice.by]}</strong></span>
          <span className="ev-kb-inline-actions">
            <Button variant="primary" size="sm" loading={busy} onClick={() => { void commit(notice.accelerator, true); }}>Swap</Button>
            <Button variant="quiet" size="sm" disabled={busy} onClick={() => setNotice(null)}>Cancel</Button>
          </span>
        </div>
      ) : null}

      {notice?.kind === 'conflict' ? (
        <div className="ev-kb-inline-bar" data-tone="warn" role="alert">
          <span>Conflicts with <strong>{shortConflictLabel(notice.conflict)}</strong></span>
          <span className="ev-kb-inline-actions">
            {notice.conflict.kind === 'system' ? (
              <>
                <Button variant="primary" size="sm" loading={busy} onClick={() => { void takeFromMacos(notice.accelerator); }}>Turn off in macOS</Button>
                <Button variant="quiet" size="sm" onClick={() => { void openKeyboardSettings().catch(() => {}); }}>Keyboard Settings</Button>
              </>
            ) : (
              <Button variant="primary" size="sm" loading={busy} onClick={() => { void commit(notice.accelerator); }}>{notice.accelerator === value ? 'Keep it' : 'Use anyway'}</Button>
            )}
            {notice.accelerator === value ? (
              <Button variant="quiet" size="sm" disabled={busy} onClick={record}>Change keys</Button>
            ) : null}
            <Button variant="quiet" size="sm" disabled={busy} onClick={() => setNotice(null)}>Cancel</Button>
          </span>
        </div>
      ) : null}

      {value === FN && !recording && shortcuts.fn && !fnReady(shortcuts.fn) ? (
        <FnSetupCard fn={shortcuts.fn} onRecheck={recheckFn} />
      ) : null}

      {isFnChord(value) && !recording && shortcuts.fn?.accessibility === false ? (
        <div className="ev-kb-inline-bar" data-tone="warn">
          <span>{keysText(value)} requires Accessibility permission</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void requestAccessibility()
                .catch(() => false)
                .then((granted) => (granted ? undefined : openPrivacySettings('accessibility')))
                .catch(() => {})
                .finally(() => { void recheckFn(); });
            }}
          >
            Grant Access
          </Button>
        </div>
      ) : null}
    </div>
  );
}

interface ShortcutSpec {
  action: HotkeyAction;
  label: string;
  tooltip: string;
  keywords: string;
  icon: LucideIcon;
}

const SHORTCUT_GROUPS: { id: string; title: string; items: ShortcutSpec[] }[] = [
  {
    id: 'capture',
    title: 'Capture',
    items: [
      { action: 'screenshot', label: 'Take screenshot', tooltip: 'Save a screenshot to Eavesy. During a meeting it joins the meeting.', keywords: 'screenshot take capture screen image snap picture', icon: Camera },
      { action: 'screen', label: 'Record screen', tooltip: 'Press to start a screen recording with audio, press again to stop', keywords: 'record screen video loom capture', icon: Video },
      { action: 'meeting', label: 'Record meeting', tooltip: 'Press to record both sides of a call, press again to stop', keywords: 'record meeting call audio system zoom meet teams', icon: Radio },
      { action: 'voice_note', label: 'Record voice note', tooltip: 'Press to record a voice note you keep, press again to stop', keywords: 'voice note memo record audio mic', icon: AudioWaveform },
      { action: 'screen_context', label: 'Capture screen context', tooltip: 'Snapshot the active window, URL and text for AI agents', keywords: 'screen context window snapshot agent', icon: ScanText },
    ],
  },
  {
    id: 'voice',
    title: 'Talk and write',
    items: [
      { action: 'dictation', label: 'Talk', tooltip: 'Hold or tap to dictate into the app you are in', keywords: 'talk dictate voice mic type speech', icon: Mic },
      { action: 'assistant', label: 'Talk to Eavesy', tooltip: 'Ask Eavesy by voice', keywords: 'assistant ask ai voice talk to eavesy', icon: AudioLines },
      { action: 'note', label: 'Quick note', tooltip: 'Jump to the note box in the floating bar', keywords: 'quick note jot text capture', icon: StickyNote },
      { action: 'paste_last', label: 'Paste last dictation', tooltip: 'Insert your most recent dictation into the current text box', keywords: 'recover retry insert previous paste', icon: ClipboardList },
      { action: 'undo_last', label: 'Undo last dictation', tooltip: 'Remove unchanged dictated words in the original Mac text box', keywords: 'remove undo previous paste', icon: RotateCcw },
      { action: 'fill', label: 'Fill field', tooltip: 'Paste a saved value into the form field you are in', keywords: 'fill form snippet autofill paste email', icon: TextCursorInput },
    ],
  },
  {
    id: 'open',
    title: 'Open',
    items: [
      { action: 'spotlight', label: 'Search', tooltip: 'Search your captures and Eavesy commands', keywords: 'spotlight search launcher find commands cmd space', icon: Search },
      { action: 'toggle', label: 'Open Eavesy', tooltip: 'Show or hide the Eavesy panel', keywords: 'open eavesy panel window toggle history', icon: AppWindow },
      { action: 'screenshots', label: 'Screenshot history', tooltip: 'Browse and paste recent screenshots', keywords: 'screenshots images history snaps', icon: Images },
      { action: 'clipboard', label: 'Clipboard history', tooltip: 'Browse and paste recently copied items', keywords: 'clipboard history copy paste', icon: ClipboardList },
      { action: 'downloads', label: 'Downloads', tooltip: 'Browse, paste and drag recent downloads', keywords: 'downloads folder files recent drop attach', icon: FolderDown },
      { action: 'overview', label: 'Sessions overview', tooltip: 'Show your AI agent sessions and dev ports', keywords: 'sessions overview drawer claude codex ports agents', icon: Layers },
      { action: 'control', label: 'Show or hide pill', tooltip: 'Hide the floating bar, or bring it back', keywords: 'hide show pill hud bar control screen share', icon: EyeOff },
    ],
  },
];

/**
 * Keybinding table for Settings → Shortcuts, grouped by what you're doing.
 * Clean filter bar, compact icon + command rows, click-to-rebind pills, zero prose walls.
 */
export function ShortcutsPanel({ shortcuts }: { shortcuts: Shortcuts }) {
  const [filter, setFilter] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const hasCustom = useMemo(() => {
    if (!shortcuts.bindings) return false;
    return (Object.keys(shortcuts.defaults) as HotkeyAction[]).some(
      (k) => shortcuts.bindings?.[k] !== shortcuts.defaults[k],
    );
  }, [shortcuts.bindings, shortcuts.defaults]);

  const filteredGroups = useMemo(() => {
    const q = filter.trim().toLowerCase();

    return SHORTCUT_GROUPS.map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        if (item.action === 'undo_last' && !navigator.platform.startsWith('Mac')) return false;
        const keys = keysText(shortcuts.bindings?.[item.action] ?? '').toLowerCase();
        return (
          item.label.toLowerCase().includes(q) ||
          item.keywords.includes(q) ||
          keys.includes(q)
        );
      }),
    })).filter((group) => group.items.length > 0);
  }, [filter, shortcuts.bindings]);

  const handleResetAll = () => {
    setResetBusy(true);
    setResetError(null);
    void resetAllHotkeys()
      .then(async () => {
        setConfirmReset(false);
        await shortcuts.reload();
        shortcuts.changed();
      })
      .catch((e: unknown) =>
        setResetError(isHotkeyError(e) ? hotkeyErrorText(e, '') : errMsg(e, 'Couldn’t reset shortcuts.')),
      )
      .finally(() => setResetBusy(false));
  };

  return (
    <div className="ev-kb-panel">
      <div className="ev-kb-toolbar">
        <label className="ev-kb-search">
          <Search size={13} strokeWidth={2} aria-hidden />
          <input
            {...AS_TYPED}
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter shortcuts…"
            aria-label="Filter shortcuts"
          />
          {filter ? (
            <button type="button" className="ev-kb-search-clear" aria-label="Clear filter" onClick={() => setFilter('')}>
              <X size={12} />
            </button>
          ) : null}
        </label>

        {isDesktop() && hasCustom ? (
          confirmReset ? (
            <div className="ev-kb-reset-confirm">
              <span>Reset all?</span>
              <Button variant="primary" size="sm" loading={resetBusy} onClick={handleResetAll}>Reset</Button>
              <Button variant="quiet" size="sm" disabled={resetBusy} onClick={() => setConfirmReset(false)}>Cancel</Button>
            </div>
          ) : (
            <Button variant="quiet" size="sm" onClick={() => setConfirmReset(true)}>
              <RotateCcw size={12} strokeWidth={2} />
              Reset defaults
            </Button>
          )
        ) : null}
      </div>

      {isDesktop() && navigator.platform.startsWith('Mac') ? <AppShortcutRules shortcuts={shortcuts} /> : null}
      {resetError ? <p role="alert" className="ev-shortcut-error">{resetError}</p> : null}

      {filteredGroups.length === 0 ? (
        <div className="ev-kb-empty">No shortcuts match “{filter.trim()}”</div>
      ) : (
        filteredGroups.map((group) => (
          <section key={group.id} className="ev-kb-group">
            <header className="ev-kb-group-head">
              <span>{group.title}</span>
              <span>Hotkey</span>
            </header>
            <div className="ev-kb-table">
              {group.items.map((item) => (
                <ShortcutRow
                  key={item.action}
                  shortcuts={shortcuts}
                  action={item.action}
                  label={item.label}
                  tooltip={item.tooltip}
                  icon={item.icon}
                />
              ))}
            </div>
          </section>
        ))
      )}
    </div>
  );
}

function FnSetupCard({ fn, onRecheck }: { fn: FnStatus; onRecheck: () => Promise<void> }) {
  const [opened, setOpened] = useState(false);
  const [relaunchError, setRelaunchError] = useState<string | null>(null);
  const globeDone = fn.globe_action === 'do_nothing';
  return (
    <div className="ev-shortcut-card" data-tone="steps">
      <ol className="ev-shortcut-steps">
        <li data-done={fn.input_monitoring || undefined}>
          <StatusDisc status={fn.input_monitoring ? 'granted' : 'pending'} />
          <div className="min-w-0 flex-1">
            <p className="ev-set-label">Allow Input Monitoring</p>
            {!fn.input_monitoring ? (
              <div className="ev-shortcut-actions">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setOpened(true);
                    void requestInputMonitoring()
                      .catch(() => {})
                      .then(() => openPrivacySettings('input_monitoring'))
                      .catch(() => {})
                      .finally(() => { void onRecheck(); });
                  }}
                >
                  Open Privacy
                </Button>
                {opened ? (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      void relaunchApp().catch((e: unknown) => setRelaunchError(errMsg(e, 'Couldn’t relaunch.')));
                    }}
                  >
                    Relaunch
                  </Button>
                ) : null}
              </div>
            ) : null}
            {relaunchError ? <p role="alert" className="ev-shortcut-error">{relaunchError}</p> : null}
          </div>
        </li>
        <li data-done={globeDone || undefined}>
          <StatusDisc status={globeDone ? 'granted' : 'pending'} />
          <div className="min-w-0 flex-1">
            <p className="ev-set-label">Set “Press 🌐 key to” Do Nothing</p>
            {!globeDone ? (
              <div className="ev-shortcut-actions">
                <Button variant="outline" size="sm" onClick={() => { void openKeyboardSettings().catch(() => {}); }}>
                  Keyboard Settings
                </Button>
              </div>
            ) : null}
          </div>
        </li>
      </ol>
    </div>
  );
}

/** Kept for callers outside SettingsPanel (if any). */
export function RestoreDefaultShortcuts({ shortcuts }: { shortcuts: Shortcuts }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { bindings, defaults, reload, changed } = shortcuts;
  const anyChanged = !!bindings && (Object.keys(defaults) as HotkeyAction[]).some((k) => bindings[k] !== defaults[k]);
  if (!isDesktop() || !anyChanged) return null;
  const restore = () => {
    setBusy(true);
    setError(null);
    void resetAllHotkeys()
      .then(async () => { setConfirming(false); await reload(); changed(); })
      .catch((e: unknown) => setError(isHotkeyError(e) ? hotkeyErrorText(e, '') : errMsg(e, 'Couldn’t restore shortcuts.')))
      .finally(() => setBusy(false));
  };
  return (
    <div className="ev-shortcut-footer">
      {confirming ? (
        <>
          <span className="ev-set-hint flex-1">Reset all shortcuts to defaults?</span>
          <Button variant="quiet" size="sm" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
          <Button variant="primary" size="sm" loading={busy} onClick={restore}>Reset</Button>
        </>
      ) : (
        <button type="button" className="ev-link" onClick={() => setConfirming(true)}>Reset defaults</button>
      )}
      {error ? <p role="alert" className="ev-shortcut-error w-full">{error}</p> : null}
    </div>
  );
}


function AppShortcutRules({ shortcuts }: { shortcuts: Shortcuts }) {
  const [rules, setRules] = useState<AppShortcuts>({});
  const [app, setApp] = useState('');
  const [action, setAction] = useState<HotkeyAction>('clipboard');
  const [keys, setKeys] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const available = shortcuts.recording === null;
  const [listening, setListening] = useState(false);


  useEffect(() => {
    void getSettings().then((settings) => setRules(settings?.app_shortcuts ?? {}));
  }, []);

  useEffect(() => {
    if (!listening || !available) return;
    void suspendHotkeys(true).catch(() => {
      setListening(false);
      setError('Couldn’t record keys.');
    });
    const finish = () => {
      setListening(false);
    };
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Escape') return finish();
      const combo = acceleratorFromEvent(event);
      if (!combo) return;
      setKeys(combo);
      setWarning('');
      setError('');
      finish();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', finish);
    window.addEventListener('pointerdown', finish);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', finish);
      window.removeEventListener('pointerdown', finish);
      void suspendHotkeys(false).catch(() => {});
    };
  }, [listening, available]);

  const save = async (name: string, target: HotkeyAction, value: string | null) => {
    setBusy(true);
    setError('');
    try {
      if (value && !warning) {
        const conflict = await checkHotkey(target, value);
        if (conflict) {
          setWarning(`Also used by ${shortConflictLabel(conflict)}. The app may still handle it.`);
          return;
        }
      }
      setRules(await saveAppShortcut(name, target, value));
      setWarning('');
      setKeys('');
      shortcuts.changed();
    } catch (e) {
      setError(isHotkeyError(e) ? hotkeyErrorText(e, value ?? '') : errMsg(e, 'Couldn’t save app shortcut.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="ev-kb-group">
      <summary className="ev-kb-group-head">App shortcuts ({Object.keys(rules).length})</summary>
      <p className="ev-set-hint">Use the app’s menu bar name. Leave the keys to that app or choose different keys for Eavesy. Remove a rule to restore the global shortcut.</p>
      <div className="ev-kb-inline-bar">
        <label className="ev-kb-search">
          <input {...AS_TYPED} aria-label="App name" placeholder="ChatGPT" value={app} disabled={busy}
            onChange={e => { setApp(e.target.value); setWarning(''); }} />
        </label>
        <Select label="Action" value={action} disabled={busy}
          options={SHORTCUT_GROUPS.flatMap(group => group.items.map(item => ({ value: item.action, label: item.label })))}
          onChange={next => { setAction(next); setKeys(''); setWarning(''); }} />
      </div>
      <div className="ev-kb-inline-bar">
        <Button size="sm" variant="quiet" disabled={busy || !app.trim() || listening}
          onClick={() => void save(app, action, '')}>Let app handle keys</Button>
        <Button size="sm" variant="outline" disabled={busy || !!shortcuts.recording}
          onClick={() => { setListening(true); }}>
          {listening ? 'Press keys…' : keys ? keysText(keys) : 'Choose Eavesy keys'}
        </Button>
        {keys ? <Button size="sm" variant="primary" disabled={busy || !app.trim() || listening}
          onClick={() => void save(app, action, keys)}>{warning ? 'Use anyway' : 'Save'}</Button> : null}
      </div>
      {warning ? <div role="alert" className="ev-kb-inline-bar" data-tone="warn">{warning}</div> : null}
      {error ? <div role="alert" className="ev-kb-inline-bar" data-tone="error">{error}</div> : null}
      {Object.entries(rules).map(([name, actions]) => Object.entries(actions).map(([key, value]) => (
        <div key={name + '/' + key} className="ev-kb-inline-bar">
          <span>{name} · {SHORTCUT_LABELS[key as HotkeyAction]} · {value ? keysText(value) : 'App handles keys'}</span>
          <Button size="sm" variant="quiet" disabled={busy} onClick={() => void save(name, key as HotkeyAction, null)}>Remove</Button>
        </div>
      )))}
    </details>
  );
}
