'use client';

import { flushSync } from 'react-dom';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Mic, Square, X } from 'lucide-react';
import {
  captureScreenContext,
  discardScreenContext,
  completeSetup,
  errMsg,
  getSettings,
  getSetupStatus,
  hidePanel,
  importFiles,
  onAssistantShow,
  onDictionaryLearning,
  onDragDrop,
  onLauncherCapture,
  onLauncherOpened,
  onLauncherRecordings,
  onLauncherSearch,
  onLauncherSetup,
  onRecordingsUpdated,
  onScreenContextCaptured,
  openSettingsWindow,
  pasteToComposer,
  pickAndImportFiles,
  relaunchApp,
  saveNote,
  setPanelPinned,
  setupStepShown,
  setSetupLayout,
  toggleOverview,
  type ImportResult,
  type PrivacyPane,
  type ScreenContextDraft,
} from '@/lib/desktop/bridge';
import { assistantModelInfo, chosenAssistantModel } from '@/lib/ai/model-choice';
import { learnedLabel } from '@/lib/desktop/learning';
import { prettyAccel } from '@/lib/launcher/accel';
import { connectedProvidersOf, useAccountPrefs } from './account-settings';
import { FILTERS, timeOfDay, type HistoryFilter } from './history-model';
import { CaptureHistory, focusSearch, type AskAbout } from './capture-history';
import { CaptureToolbar } from './capture-toolbar';
import { EavesyConversation } from './eavesy-conversation';
import { EffortPicker, ModelPicker } from './model-picker';
import { ScreenContextView } from './screen-context-view';
import { ASK_CAPTURES, askMessage, type AskCapture } from './eavesy-model';
import { LauncherToast } from './launcher-toast';
import { controlListName, isLimited, usesFnKey } from './permission-checklist';
import { ResizeHandles } from './resize-handles';
import { AFTER_SIGN_IN, SetupView, setWentWithoutAccount, wentWithoutAccount } from './setup-view';
import { TitleBar } from './title-bar';
import { ProjectChip } from './project-chip';
import { Button, Composer, IconButton, type ComposerHandle } from './ui';
import { useAccount } from './use-account';
import { useCaptureSession } from './use-capture-session';
import { useEavesy } from './use-eavesy';
import { useProject } from './use-project';
import { useSavedPrompts } from './use-saved-prompts';
import { useSetupPermissions } from './use-setup-permissions';
import { useSignedOut } from './use-signed-out';
import { useToastTasks } from './use-toast-tasks';

type PanelView = 'setup' | 'list';

/** A key press meant for a field (or a pop-up list), which the panel's shortcuts leave alone. */
function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement
    || (target instanceof HTMLElement && target.isContentEditable);
}

/**
 * The macOS capture panel (DESIGN.md §5–6): title bar, capture toolbar, history
 * and the ask bar, or the first-run setup. Asking Eavesy opens the conversation
 * in place of the history; the ask bar stays put. Settings live in their own window.
 */
export function DesktopPanel() {
  const [view, setView] = useState<PanelView>('setup');
  // The conversation with Eavesy, open in place of the captures. Captures are home.
  const [conversation, setConversation] = useState(false);
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;
  const [setupKnown, setSetupKnown] = useState(false);
  const setupForced = useRef(false);
  const [setupStep, setSetupStep] = useState(0);
  const [setupPaired, setSetupPaired] = useState(false);
  // Bumped each time the panel opens, so prompts edited elsewhere show up and search starts fresh.
  const [opened, setOpened] = useState(0);
  const [searchRequest, setSearchRequest] = useState<{ query: string; filter: HistoryFilter; nonce: number } | null>(null);
  const [captureRequest, setCaptureRequest] = useState<{ id: string; nonce: number; open: boolean; kind: 'notes' | null } | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [toggleHotkey, setToggleHotkey] = useState('⌘⇧Space');
  const [dictationHotkey, setDictationHotkey] = useState('');
  const [overviewHotkey, setOverviewHotkey] = useState('');
  // Screen contexts not saved yet. Going elsewhere keeps them, and the list offers each one back.
  const [contextDrafts, setContextDrafts] = useState<ScreenContextDraft[]>([]);
  const [contextOpenId, setContextOpenId] = useState<string | null>(null);
  const contextShown = view === 'list' && contextDrafts.some((draft) => draft.id === contextOpenId);
  // The ones with something written on them, which another capture never replaces.
  const contextWritten = useRef(new Set<string>());
  const openContext = useCallback((id: string) => {
    setView((v) => (v === 'setup' ? v : 'list'));
    setConversation(false);
    setContextOpenId(id);
  }, []);
  const showContext = useCallback((draft: ScreenContextDraft) => {
    const written = new Set(contextWritten.current);
    setContextDrafts((current) => [...current.filter((d) => d.id !== draft.id && (written.has(d.id) || !!d.voice_note?.trim())), draft]);
    openContext(draft.id);
  }, [openContext]);
  const noteRef = useRef<ComposerHandle>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Search lives in the history's list bar, which owns its state; the panel only focuses it.
  const panelRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  // Before the history has loaded there is no search yet, so the panel itself takes focus.
  const focusPanel = useCallback(() => {
    if (searchRef.current) focusSearch(searchRef.current);
    else panelRef.current?.focus({ preventScroll: true });
    searchRef.current?.select();
  }, []);

  // Each time setup shows a step (a new step, a return from Settings, or the panel reopened
  // on it), for analytics: an install that never finishes shows where it stopped.
  useEffect(() => {
    if (setupKnown && view === 'setup') void setupStepShown(setupStep);
  }, [setupKnown, view, setupStep, opened]);

  // Setup gets a roomier panel; the captures go back to the size the person chose.
  const setupLayout = setupKnown && view === 'setup';
  useEffect(() => {
    if (setupKnown) void setSetupLayout(setupLayout).catch(() => {});
  }, [setupKnown, setupLayout]);

  const { toast, flash, runTask } = useToastTasks();
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    void onDictionaryLearning(event => {
      const learned = learnedLabel(event);
      if (learned) flash(`${learned} to your dictionary`);
      else if (event.status === 'failed' && event.message) flash(event.message, 5000, 'warn');
    }).then(stop => { if (cancelled) stop(); else dispose = stop; });
    return () => { cancelled = true; dispose?.(); };
  }, [flash]);

  const eavesy = useEavesy(flash);
  const openConversation = useCallback((focusBar = true) => {
    setView((v) => (v === 'setup' ? v : 'list'));
    setContextOpenId(null);
    setConversation(true);
    if (focusBar) requestAnimationFrame(() => composerRef.current?.focus());
  }, []);
  /** To the library, from the conversation or a screen context. */
  const goLibrary = useCallback(() => {
    setContextOpenId(null);
    setConversation(false);
    requestAnimationFrame(() => noteRef.current?.focus());
  }, []);
  /** Saved or thrown away: back to the library, with the keys where leaving any other way puts them. */
  const closeContext = useCallback((id: string) => {
    contextWritten.current.delete(id);
    setContextDrafts((current) => current.filter((draft) => draft.id !== id));
    goLibrary();
  }, [goLibrary]);
  // A talk turn left a card, or Open on the pill: show the conversation.
  useEffect(() => {
    const off = onAssistantShow(() => openConversation());
    return () => { void off.then((stop) => stop()); };
  }, [openConversation]);

  // Captures you attached to the next question. Their words go with it, and only then.
  const [attached, setAttached] = useState<AskCapture[]>([]);
  const attachedIds = useMemo(() => new Set(attached.map((capture) => capture.id)), [attached]);
  const attachedRef = useRef(attached);
  attachedRef.current = attached;
  const offRecordRef = useRef(false);
  offRecordRef.current = eavesy.thread.off_record === true;
  useEffect(() => { if (eavesy.thread.off_record) setAttached([]); }, [eavesy.thread.off_record]);
  const askAbout = useCallback<AskAbout>((id, load) => {
    if (attachedRef.current.some((capture) => capture.id === id)) {
      setAttached((current) => current.filter((capture) => capture.id !== id));
      return;
    }
    // Off the record, Eavesy reads nothing of yours, attached or not.
    if (offRecordRef.current) {
      flash('This conversation is off the record, so it can’t read your captures. Clear it to ask about them.', 5000, 'warn');
      return;
    }
    if (attachedRef.current.length >= ASK_CAPTURES) {
      flash(`Ask about up to ${ASK_CAPTURES} captures at a time`, 4000, 'warn');
      return;
    }
    runTask(async () => {
      const capture = await load();
      if (!capture.text.trim()) { flash('There are no words in that one to ask about', 4000, 'warn'); return; }
      setAttached((current) => (current.some((c) => c.id === id) || current.length >= ASK_CAPTURES ? current : [...current, capture]));
      openConversation();
    }, 'Couldn’t read that capture');
  }, [flash, runTask, openConversation]);
  // Cut to fit one message: said on the chip before you send.
  const trimmed = useMemo(() => new Set(askMessage('', attached).trimmed), [attached]);

  const ask = useCallback(async (text: string) => {
    // Going off the record after attaching takes them off: nothing of yours is read there.
    const sending = offRecordRef.current ? [] : attachedRef.current;
    const message = askMessage(text, sending);
    if (!message.fits) {
      const reason = sending.length ? 'That question is too long to send with captures. Shorten it, or take one off.' : 'That’s too long to send to Eavesy in one go.';
      flash(reason, 5000, 'warn');
      throw new Error(reason);
    }
    setAttached([]);
    setConversation(true);
    try {
      await eavesy.send(message.text);
    } catch (error) {
      // Put them back beside anything attached while it was sending.
      setAttached((current) => [...sending, ...current.filter((c) => !sending.some((s) => s.id === c.id))].slice(0, ASK_CAPTURES));
      throw error;
    }
  }, [eavesy, flash]);

  const refreshSetup = useCallback(async (chooseView = false) => {
    try {
      const status = await getSetupStatus();
      if (status) setSetupPaired(status.paired);
      // Eavesy reopened partway through (some permissions need that): carry on after the sign-in screen.
      if (status && (status.paired || wentWithoutAccount()) && !status.completed && !setupForced.current) setSetupStep((step) => Math.max(step, AFTER_SIGN_IN));
      if (chooseView) {
        setView((current) =>
          current === 'setup' && setupForced.current
            ? current
            : status && !status.completed
              ? 'setup'
              : 'list',
        );
      }
    } finally {
      setSetupKnown(true);
    }
  }, []);

  const { account, connecting, connect, cancelConnect, disconnect, refresh: refreshAccount } = useAccount({
    flash,
    runTask,
    afterSignIn: () => refreshSetup(true),
  });
  const accountKey = account ? (account.email ?? account.name ?? 'signed-in') : null;
  const { prefs, update: updatePrefs, retry: refreshPrefs } = useAccountPrefs(accountKey);
  const refreshPrefsRef = useRef(refreshPrefs);
  refreshPrefsRef.current = refreshPrefs;
  useEffect(() => {
    if (opened > 0 && accountKey !== null) refreshPrefsRef.current();
  }, [opened, accountKey]);

  const connectedProviders = useMemo(() => connectedProvidersOf(prefs), [prefs]);
  const activeAssistantModelId = chosenAssistantModel(prefs?.assistantModel, connectedProviders);
  const activeAssistantModelInfo = assistantModelInfo(activeAssistantModelId);
  const composerFooter = account ? (
    <>
      <ModelPicker
        model={prefs?.assistantModel ?? null}
        connected={connectedProviders}
        disabled={eavesy.thread.busy}
        onSelect={(nextModel) => {
          updatePrefs({ assistantModel: nextModel }, { assistantModel: nextModel });
        }}
        onManageKeys={() => {
          void openSettingsWindow('assistant');
        }}
      />
      {activeAssistantModelInfo.supportsThinking ? (
        <EffortPicker
          effort={prefs?.assistantEffort ?? null}
          disabled={eavesy.thread.busy}
          onSelect={(nextEffort) => {
            updatePrefs({ assistantEffort: nextEffort }, { assistantEffort: nextEffort });
          }}
        />
      ) : null}
    </>
  ) : undefined;
  useEffect(() => {
    if (account !== undefined) setSetupPaired(account !== null);
  }, [account]);
  const savedPrompts = useSavedPrompts(!!account, opened);
  const project = useProject(!!account);
  const projectIdRef = useRef<string | undefined>(undefined);
  projectIdRef.current = project.active?.id;
  const signedOut = useSignedOut(true, runTask);

  const fnInUse = usesFnKey(dictationHotkey, toggleHotkey);
  const {
    setupPermissions,
    setSetupPermissions,
    checkingSetupPermissions,
    requestSetupPermission,
    openPrivacy,
  } = useSetupPermissions({ desktop: true, poll: view === 'setup', fnInUse, flash, runTask });

  const bumpHistory = useCallback(() => setHistoryRevision((revision) => revision + 1), []);
  const capture = useCaptureSession({
    flash,
    runTask,
    projectIdRef,
    permissions: setupPermissions,
    setPermissions: setSetupPermissions,
    onStopped: bumpHistory,
  });
  const { live, recording, notice, clearNotice } = capture;

  // A quiet, lasting note on the list while something dictation relies on is off.
  const permissionNudge: { text: string; pane: PrivacyPane } | null = !setupPermissions
    ? null
    : setupPermissions.accessibility === false
      ? {
          text: isLimited(setupPermissions, 'accessibility')
            ? 'Eavesy can type only in the apps you chose. Elsewhere, dictation is copied.'
            : `Dictation is copied, not pasted: ${controlListName(setupPermissions)} is off for Eavesy.`,
          pane: 'accessibility',
        }
      : setupPermissions.inputMonitoring === false && fnInUse
        ? { text: 'fn can’t start dictation: Input Monitoring is off for Eavesy.', pane: 'input_monitoring' }
        : null;

  /** Brings a capture just made into view and selects it, past any search or filter that would hide it. */
  const reveal = useCallback((id: string, kind: 'notes' | null = null) => {
    setCaptureRequest((prev) => ({ id, nonce: (prev?.nonce ?? 0) + 1, open: false, kind }));
  }, []);

  /** Something landed in the history from the composer: show it and say so quietly. */
  const landed = useCallback((result?: ImportResult | null) => {
    if (result && result.skipped.length) flash(result.skipped.join(' '), 5000, 'warn');
    if (!result || result.ids.length) {
      const id = conversationRef.current ? undefined : result?.ids.find(Boolean);
      if (id) reveal(id);
      else historyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      (conversationRef.current ? composerRef : noteRef).current?.confirm();
    }
  }, [flash, reveal]);

  /** ⌘V outside a text field: files and images save at once, text becomes a draft. */
  const pasteFromClipboard = useCallback(() => {
    runTask(async () => {
      const outcome = await pasteToComposer();
      if (outcome.kind === 'text') (conversationRef.current ? composerRef : noteRef).current?.insertText(outcome.text);
      else landed({ ids: Array.from({ length: outcome.count }, () => ''), skipped: outcome.skipped });
    }, 'Couldn’t paste that');
  }, [landed, runTask]);


  const captureShown = useCallback(() => setCaptureRequest(null), []);

  // Defer cleanup so a Strict Mode remount can reclaim the same preview.
  const activeDrafts = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const ids = contextDrafts.map((draft) => draft.id);
    activeDrafts.current = new Set(ids);
    return () => {
      activeDrafts.current = new Set();
      queueMicrotask(() => {
        for (const id of ids) if (!activeDrafts.current.has(id)) void discardScreenContext(id).catch(() => {});
      });
    };
  }, [contextDrafts]);

  const keepPinned = view === 'setup' || checkingSetupPermissions !== null || capture.preflighting || contextShown;
  useEffect(() => {
    runTask(() => setPanelPinned(keepPinned), 'Couldn’t keep the panel open');
  }, [keepPinned, runTask]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    runTask(async () => {
      const stop = await onScreenContextCaptured(showContext);
      if (disposed) stop(); else unlisten = stop;
    }, 'Couldn’t watch screen context captures');
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [runTask, showContext]);

  const triggerScreenContext = useCallback(() => {
    runTask(async () => showContext(await captureScreenContext()), 'Couldn’t capture screen context');
  }, [runTask, showContext]);

  // The tray's "Recordings" and "Set up" items.
  useEffect(() => {
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    runTask(async () => {
      const listeners = await Promise.all([
        onLauncherRecordings(() => { setView((v) => (v === 'setup' ? v : 'list')); setConversation(false); setContextOpenId(null); historyRef.current?.scrollTo({ top: 0 }); }),
        onLauncherSearch(({ query, filter }) => {
          setView((v) => (v === 'setup' ? v : 'list'));
          setConversation(false);
          setContextOpenId(null);
          setSearchRequest((prev) => ({ query, filter: FILTERS.some((f) => f.value === filter) ? filter as HistoryFilter : 'all', nonce: (prev?.nonce ?? 0) + 1 }));
        }),
        onLauncherCapture((id) => {
          setView((v) => (v === 'setup' ? v : 'list'));
          setConversation(false);
          setContextOpenId(null);
          setCaptureRequest((prev) => ({ id, nonce: (prev?.nonce ?? 0) + 1, open: true, kind: null }));
        }),
        onLauncherSetup(() => { setupForced.current = true; setWentWithoutAccount(false); setSetupStep(0); setView('setup'); }),
      ]);
      if (disposed) listeners.forEach((off) => off()); else unlisteners.push(...listeners);
    });
    return () => { disposed = true; unlisteners.forEach((off) => off()); };
  }, [runTask]);

  useEffect(() => {
    runTask(async () => {
      const settings = await getSettings();
      if (settings?.toggle_hotkey) setToggleHotkey(prettyAccel(settings.toggle_hotkey));
      if (settings?.dictation_hotkey) setDictationHotkey(prettyAccel(settings.dictation_hotkey));
      if (settings?.overview_hotkey) setOverviewHotkey(prettyAccel(settings.overview_hotkey));
    }, 'Couldn’t load desktop settings');
    runTask(() => refreshSetup(true), 'Couldn’t load setup status');
  }, [refreshSetup, runTask]);

  // Every native "recordings changed" event; the history debounces and batches them.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    runTask(async () => {
      const stopListening = await onRecordingsUpdated(bumpHistory);
      if (disposed) stopListening();
      else unlisten = stopListening;
    }, 'Couldn’t watch recording updates');
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [bumpHistory, runTask]);

  // Native drag-drop (real file paths): the composer becomes the drop target.
  // Subscribed once; the handler reads the latest callbacks through a ref.
  const onDrop = useRef<(paths: string[]) => void>(() => {});
  useEffect(() => {
    onDrop.current = (paths) => runTask(async () => landed(await importFiles(paths)), 'Couldn’t add those files');
  }, [landed, runTask]);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void onDragDrop((event) => {
      if (event.type === 'enter' || event.type === 'over') setDragging(true);
      else if (event.type === 'leave') setDragging(false);
      else {
        setDragging(false);
        setView('list');
        setContextOpenId(null);
        onDrop.current(event.paths);
      }
    })
      .then((off) => { if (disposed) off(); else unlisten = off; })
      .catch((error: unknown) => flash(errMsg(error, 'Couldn’t listen for dropped files'), 5000, 'warn'));
    return () => { disposed = true; unlisten?.(); };
  }, [flash]);

  useEffect(() => {
    focusPanel();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    runTask(async () => {
      const stopListening = await onLauncherOpened(() => {
        const held = document.activeElement;
        setupForced.current = false;
        setView((v) => (v === 'setup' ? v : 'list'));
        historyRef.current?.scrollTo({ top: 0 });
        setOpened((n) => n + 1);
        clearNotice();
        runTask(() => refreshSetup(true), 'Couldn’t refresh setup status');
        runTask(refreshAccount);
        // Back mid-conversation: the ask bar takes the keys. Otherwise search does, quietly.
        requestAnimationFrame(() => {
          if (conversationRef.current) composerRef.current?.focus();
          else focusPanel();
          // The Mac's web view doesn't restyle the button that had the keys when the panel closed, so
          // its focus ring stays on. A change to its own style makes it.
          if (!(held instanceof HTMLElement) || held === document.activeElement) return;
          held.style.setProperty('--ev-restyle', '1');
          requestAnimationFrame(() => held.style.removeProperty('--ev-restyle'));
        });
      });
      if (disposed) stopListening();
      else unlisten = stopListening;
    }, 'Couldn’t register the launcher shortcut');
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [clearNotice, focusPanel, refreshSetup, refreshAccount, runTask]);

  const goSettings = useCallback(() => {
    runTask(() => openSettingsWindow(), 'Couldn’t open settings');
  }, [runTask]);
  const manageProjects = useCallback(() => {
    runTask(() => openSettingsWindow('projects'), 'Couldn’t open settings');
  }, [runTask]);

  // Document-level keys for the list view, so they work wherever focus is
  // (the panel div only gets keys while it has focus): ⌘V pastes, / searches,
  // N goes to the ask bar, ⌘J opens or leaves the conversation, Esc steps back
  // out of the conversation and then closes. A screen context takes its own Esc.
  useEffect(() => {
    if (view !== 'list') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      // A menu handles its own keys, even when focus has left it for the body.
      const inMenu = !!target?.closest('[role="menu"]') || !!document.querySelector('[role="menu"][data-state="open"]');
      if (inMenu || document.querySelector('[role="dialog"][data-state="open"]')) return;
      const meta = e.metaKey || e.ctrlKey;
      // Intentionally active from inputs/ask bar too so users can switch views without leaving typing focus.
      if (meta && !e.shiftKey && !e.altKey && (e.key.toLowerCase() === 'j' || e.key === '1' || e.key === '2')) {
        e.preventDefault();
        const key = e.key.toLowerCase();
        if (key === '1') {
          if (conversation || contextShown) goLibrary();
        } else if (key === '2') {
          if (!conversation) openConversation();
        } else if (conversation) {
          goLibrary();
        } else {
          openConversation();
        }
        return;
      }
      if (contextShown) return;
      if (isTyping(target)) {
        if (e.key === 'Escape' && target === searchRef.current && !searchRef.current?.value) {
          e.preventDefault();
          runTask(hidePanel, 'Couldn’t close the panel');
        }
        return;
      }
      if (meta && e.key === ',') {
        e.preventDefault();
        goSettings();
      } else if (meta && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        pasteFromClipboard();
      } else if (!meta && !e.altKey && e.key === '/') {
        e.preventDefault();
        // Search is on the captures, so it brings them back first. All of it before the next key,
        // so words typed straight after "/" or N keep their first letter.
        flushSync(() => setConversation(false));
        if (searchRef.current) focusSearch(searchRef.current);
      } else if (!meta && !e.altKey && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        flushSync(() => setConversation(false));
        noteRef.current?.focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (conversation) goLibrary();
        else runTask(hidePanel, 'Couldn’t close the panel');
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [view, conversation, contextShown, openConversation, goLibrary, pasteFromClipboard, goSettings, runTask]);

  // Keys while focus is in the panel itself: ⌘, opens Settings, and Esc closes setup.
  const onPanelKeyDown = useCallback((e: ReactKeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); goSettings(); return; }
    if (view === 'setup' && e.key === 'Escape') {
      e.preventDefault();
      runTask(hidePanel, 'Couldn’t close the panel');
    }
  }, [goSettings, runTask, view]);

  const reloadShortcuts = useCallback(() => runTask(async () => {
    const saved = await getSettings();
    if (saved) {
      setToggleHotkey(prettyAccel(saved.toggle_hotkey));
      setDictationHotkey(prettyAccel(saved.dictation_hotkey));
    }
  }), [runTask]);

  /** Resolves with whether setup was saved as finished; a failure is shown here. */
  const finishSetup = useCallback(async (): Promise<boolean> => {
    try {
      await completeSetup();
      setWentWithoutAccount(false);
      setupForced.current = false;
      setView('list');
      searchRef.current?.focus();
      return true;
    } catch (error) {
      flash(errMsg(error, 'Couldn’t finish setup'));
      return false;
    }
  }, [flash]);

  const runNotice = useCallback(() => {
    if (!notice) return;
    if (notice.pane) { openPrivacy(notice.pane); return; }
    clearNotice();
    notice.retry?.();
  }, [clearNotice, notice, openPrivacy]);

  const askBarTop = attached.length ? (
    <div className="ev-ask-about" role="group" aria-label="Asking about">
      {attached.map((capture) => (
        <span key={capture.id} className="ev-ask-chip" title={trimmed.has(capture.id) ? 'Too long to send whole: Eavesy gets the start' : undefined}>
          <span className="ev-ask-chip-label">{capture.label}{trimmed.has(capture.id) ? ' · trimmed' : ''}</span>
          <IconButton size={24} label={`Don’t send ${capture.label}`} icon={X} onClick={() => setAttached((current) => current.filter((c) => c.id !== capture.id))} />
        </span>
      ))}
    </div>
  ) : null;

  return (
    <div className="launcher-scope fixed inset-0 flex items-stretch justify-stretch" data-desktop="true">
      <div
        data-dragging={dragging}
        className="launcher-panel ev-panel relative z-10 flex h-full w-full flex-col overflow-hidden rounded-[12px] border border-border outline-none"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={onPanelKeyDown}
      >
        <ResizeHandles />
        <TitleBar
          setup={view === 'setup'}
          account={account}
          connecting={connecting}
          signedOut={signedOut}
          goSettings={goSettings}
          connect={connect}
          disconnect={disconnect}
          runTask={runTask}
          activeTab={contextShown ? undefined : conversation ? 'ask' : 'captures'}
          onTabChange={(tab) => (tab === 'ask' ? openConversation() : goLibrary())}
          onOpenSessions={() => runTask(toggleOverview, 'Couldn’t open your agent sessions')}
          sessionsHotkey={overviewHotkey}
          waitingCount={eavesy.state?.cards.length ?? 0}
        />
        {view === 'list' && (!conversation || live) && !contextShown && (
          <CaptureToolbar
            live={live}
            busy={capture.starting || capture.shooting}
            dictationHotkey={dictationHotkey}
            destination={account && project ? <ProjectChip choice={project} runTask={runTask} onManage={manageProjects} /> : null}
            onTalk={() => runTask(() => capture.begin('audio', { source: 'mic', dictation: true }))}
            onMeeting={() => runTask(() => capture.begin('audio', { source: 'mixed' }))}
            onVideo={() => runTask(() => capture.begin('screen', { mic: true }))}
            onScreenshot={capture.screenshot}
            onScreenContext={triggerScreenContext}
            onStop={() => runTask(capture.stop, 'Couldn’t stop the recording')}
            onCancel={() => runTask(capture.cancel, 'Couldn’t cancel the recording')}
          />
        )}
        {view === 'list' && notice && (
          <div role="alert" className="ev-banner">
            <span>{notice.text}</span>
            <button type="button" className="ev-link" onClick={runNotice}>{notice.action}</button>
          </div>
        )}
        {view === 'list' && signedOut && account !== null && (
          <div role="alert" className="ev-banner">
            <span>Sync is paused. Captures stay on this Mac until you sign in again.</span>
            <button type="button" className="ev-link" disabled={connecting} onClick={connect}>Sign in</button>
          </div>
        )}
        {view === 'list' && permissionNudge && (
          <div role="status" className="ev-banner" data-tone="quiet">
            <span>{permissionNudge.text}</span>
            <button type="button" className="ev-link" onClick={() => openPrivacy(permissionNudge.pane)}>Open Settings</button>
          </div>
        )}
        {view === 'list' && !contextShown && contextDrafts.map((draft) => {
          const which = `${draft.app_name || 'your last window'}, ${timeOfDay(draft.captured_at_ms)}`;
          return (
            <div key={draft.id} role="status" className="ev-banner" data-tone="quiet">
              <span>The screen context from {which}, isn’t saved yet.</span>
              <span className="ev-banner-actions">
                <Button variant="outline" size="sm" aria-label={`Continue: ${which}`} onClick={() => openContext(draft.id)}>Continue</Button>
                <Button variant="quiet" size="sm" aria-label={`Discard: ${which}`} onClick={() => closeContext(draft.id)}>Discard</Button>
              </span>
            </div>
          );
        })}
        {/* Kept mounted wherever the person goes, setup included, so what they wrote waits for them. */}
        {contextDrafts.map((draft) => (
          <ScreenContextView
            key={draft.id}
            shown={contextShown && draft.id === contextOpenId}
            draft={draft}
            signedIn={account === undefined ? undefined : account !== null}
            onWrote={(wrote) => { if (wrote) contextWritten.current.add(draft.id); else contextWritten.current.delete(draft.id); }}
            onSaved={(saved, mode) => {
              closeContext(draft.id);
              reveal(saved.id);
              if (mode === 'copied') flash('Copied context & updated ~/Eavesy/Captures/latest.md');
              else if (mode === 'saved') flash('Saved to ~/Eavesy/Captures/latest.md');
            }}
            onBack={goLibrary}
            onDiscard={() => closeContext(draft.id)}
          />
        ))}
        {!setupKnown ? (
          <div className="min-h-0 flex-1" aria-busy="true" />
        ) : view === 'setup' ? (
          <SetupView
            step={setupStep}
            onStep={setSetupStep}
            paired={setupPaired}
            connecting={connecting}
            account={account}
            permissions={setupPermissions}
            checking={checkingSetupPermissions}
            listening={!!recording && capture.phase !== 'transcribing'}
            liveSessionId={recording?.session.session_id ?? null}
            dictationHotkey={dictationHotkey}
            toggleHotkey={toggleHotkey}
            onConnect={connect}
            onCancelConnect={cancelConnect}
            onRequest={requestSetupPermission}
            onOpenPrivacy={openPrivacy}
            onRelaunch={() => runTask(relaunchApp, 'Couldn’t reopen Eavesy')}
            onShortcutsChanged={reloadShortcuts}
            onFinish={() => runTask(async () => {
              // The toast is about Talk, so it looks at the dictation shortcut alone.
              if (!(await finishSetup())) return;
              flash(!dictationHotkey ? 'You’re set. Give Talk a shortcut in Settings to dictate anywhere.' : usesFnKey(dictationHotkey) ? 'You’re set. Tap fn anywhere to talk.' : `You’re set. Press ${dictationHotkey} anywhere to talk.`, 5000);
            }, 'Couldn’t finish setup')}
          />
        ) : (
          <>
          {/* Kept mounted under a screen context, so a half-written note is still there after it. */}
          <div className="ev-history" hidden={contextShown} data-bar-top={conversation && !!askBarTop || undefined}>
            {conversation && <EavesyConversation eavesy={eavesy} flash={flash} onBack={goLibrary} />}
            {/* Kept mounted under the conversation, so search, filter and scroll are where you left them. */}
            <div className="ev-history-captures" hidden={conversation}>
            <CaptureHistory
              refreshRevision={historyRevision}
              openKey={opened}
              searchRequest={searchRequest}
              captureRequest={captureRequest}
              onCaptureShown={captureShown}
              onPasteFiles={pasteFromClipboard}
              prompts={savedPrompts.prompts}
              promptsError={savedPrompts.error}
              onRetryPrompts={savedPrompts.reload}
              onPromptUsed={savedPrompts.used}
              liveId={live?.sessionId ?? null}
              hasLive={live !== null}
              dictationHotkey={dictationHotkey}
              signedIn={account === undefined ? undefined : account !== null}
              onSignIn={connect}
              flash={flash}
              runTask={runTask}
              searchRef={searchRef}
              scrollRef={historyRef}
              attachedIds={attachedIds}
              onAskAbout={askAbout}
            />
            <Composer
              ref={noteRef}
              active={!conversation && !contextShown}
              dragActive={dragging}
              placeholder="Write a note"
              onSaveNote={async (text) => {
                reveal(await saveNote(text), 'notes');
                flash('Note saved');
              }}
              onSaveError={(error) => flash(errMsg(error, 'Couldn’t save that note'), 5000, 'warn')}
              onFiles={pasteFromClipboard}
              onPick={() => runTask(async () => landed(await pickAndImportFiles()), 'Couldn’t add those files')}
              onEscapeEmpty={focusPanel}
            />
            </div>
            <div className="ev-history-captures" hidden={!conversation}>
            <Composer
              ref={composerRef}
              active={conversation}
              dragActive={dragging}
              placeholder={attached.length ? `Ask about ${attached.length === 1 ? 'this capture' : 'these captures'}…` : 'Ask Eavesy about your recordings'}
              onAsk={ask}
              askAlways
              askBlocked={eavesy.thread.busy ? 'Eavesy is still answering' : eavesy.holding ? 'Finish clearing the conversation first' : undefined}
              top={askBarTop}
              footer={composerFooter}
              tools={(
                <IconButton
                  className="ev-composer-mic"
                  icon={eavesy.listening ? Square : Mic}
                  filled={eavesy.listening}
                  label={eavesy.listening
                    ? 'Stop and send'
                    : attached.length
                      ? 'Type your question to send captures with it'
                      : eavesy.talkKeys ? `Talk to Eavesy (${eavesy.talkKeys})` : 'Talk to Eavesy'}
                  disabled={!eavesy.listening && (attached.length > 0 || eavesy.thread.busy || eavesy.holding)}
                  onClick={() => { setConversation(true); eavesy.talk(); }}
                />
              )}
              onSaveError={(error) => flash(errMsg(error, 'Couldn’t save that note'), 5000, 'warn')}
              onSaveNote={async (text) => {
                await saveNote(text);
                flash('Note saved to your library');
              }}
              onFiles={pasteFromClipboard}
              onPick={() => runTask(async () => landed(await pickAndImportFiles()), 'Couldn’t add those files')}
              onEscapeEmpty={() => {
                // Step back one thing at a time: the attached captures, the conversation, then the panel.
                if (attachedRef.current.length) { setAttached([]); requestAnimationFrame(() => composerRef.current?.focus()); }
                else if (conversation) goLibrary();
                else runTask(hidePanel);
              }}
            />
            </div>
          </div>
          </>
        )}
        <LauncherToast toast={toast} />
      </div>
    </div>
  );
}
