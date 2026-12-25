'use client';

import './preferences.css';
import { workspaceConfig, type WorkspaceClient } from './workspace-config';

import { ArrowLeft, ArrowUpRight, AudioLines, BellRing, BookOpen, Bot, Cable, Check, Disc3, FolderOpen, Keyboard, Languages, Laptop, Loader2, LogOut, MessageCircle, MessageSquareText, RectangleHorizontal, RotateCcw, Search, ShieldCheck, SlidersHorizontal, UserRound } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Button, Card, IconButton, Mascot, Row, Segmented, Select, StatusDisc, Switch } from '@/components/launcher/ui';
import { ShortcutsPanel, useShortcuts } from '@/components/launcher/shortcut-row';
import { isGranted, PermissionChecklist, permissionSpecs } from '@/components/launcher/permission-checklist';
import {
  chooseRecordingsFolder,
  errMsg,
  getSettings,
  isDesktop,
  setLauncherPosition,
  setLiveCaptions,
  setTypeAsYouTalk, setDeliveryMode, recordingBytes, type DeliveryMode,
  setAutoRecordMeetings,
  setCaptureSounds,
  setSnapshots,
  setAgentHold,
  setAgentCodex,
  setAgentVoice,
  setAgentMessages,
  setAgentSpeakFinished,
  copyText,
  setHudLook,
  setHudStyle,
  setHudVisibility,
  HUD_TINTS,
  checkPermissions,
  checkForUpdates,
  getAppInfo,
  getLocalMcpInfo,
  setWorkspaceStdio,
  configureAgents, type AgentDefault, openWebApp,
  getScreenshotFolder,
  installUpdate,
  setAutoImportScreenshots,
  setClipboardHistory,
  setClipboardExclusions,
  clearClipboardHistory,
  type AccountInfo,
  type LocalMcpInfo,
  type SettingsSection,
  type HudPreviewLines,
  type HudTint,
  type HudVisibility,
  type LauncherPosition,
  type Permissions,
  type PrivacyPane,
  type Settings,
  type UpdateStatus,
} from '@/lib/desktop/bridge';
import { cn } from '@/lib/utils';
import { AGENT_INSTRUCTIONS } from '@/lib/agent-instructions';
import type { SetupPermissionKind } from './use-setup-permissions';
import { DictionarySettings } from '@/components/dictionary/dictionary-settings';
import { SnippetsSettings } from '@/components/snippets/snippets-settings';
import { WritingSettings } from './writing-settings';
import { DictationCard, LanguagesCard, ModelsCard, ProjectsSettings, useAccountPrefs, useProjects, WordsCard } from './account-settings';
import { AiProvidersCard } from './ai-providers-settings';
import { AssistantSettings } from './assistant-settings';
import { settingsMatch } from './settings-search';
import { ConnectionsSettings } from './connections-settings';
import { MachineSettings } from './machine-settings';
import { PromptsSettings } from './prompts-settings';
import { useSavedPrompts } from './use-saved-prompts';

export type AccountState = AccountInfo | null | undefined;

/**
 * The five pages the sidebar lists, in order: Shortcuts first, because they
 * are how most people drive Eavesy. Each page stacks its sections, which keep
 * their own ids so other windows and search can still open one directly.
 * Each page has its own index-tab colour.
 */
type SettingsGroup = 'shortcuts' | 'recording' | 'words' | 'connected' | 'app';
const SETTINGS_GROUPS: { id: SettingsGroup; label: string; icon: typeof SlidersHorizontal; hint: string }[] = [
  { id: 'shortcuts', label: 'Shortcuts', icon: Keyboard, hint: 'Every key Eavesy answers to. Click a key to change it.' },
  { id: 'recording', label: 'Recording', icon: Disc3, hint: 'Screenshots, screen and meeting recording, dictation, and the floating pill.' },
  { id: 'words', label: 'Words', icon: BookOpen, hint: 'Your dictionary, the prompts you reuse, and projects.' },
  { id: 'connected', label: 'AI and agents', icon: Bot, hint: 'AI models and keys, the assistant, and the agent sessions on this Mac.' },
  { id: 'app', label: 'Account', icon: UserRound, hint: 'Your account, what Eavesy may use on this Mac, and updates.' },
];

const PREVIEW_OPTIONS: { value: string; label: string }[] = [
  { value: '0', label: 'Off' },
  { value: '1', label: '1 line' },
  { value: '2', label: '2 lines' },
  { value: '4', label: '4 lines' },
  { value: '8', label: '8 lines' },
];

const TINT_LABELS: Record<HudTint, string> = { auto: 'Follows the appearance', charcoal: 'Charcoal', ink: 'Ink', forest: 'Forest', plum: 'Plum', slate: 'Slate', paper: 'Paper' };

/** How solid the pill is, in percent, as the levels Settings offers. */
const OPACITY_OPTIONS: { value: string; label: string }[] = [
  { value: '100', label: 'Solid' },
  { value: '85', label: 'A little see-through' },
  { value: '64', label: 'See-through' },
  { value: '45', label: 'Very see-through' },
  { value: '30', label: 'Barely there' },
];

const VISIBILITY_OPTIONS: { value: HudVisibility; label: string }[] = [
  { value: 'always', label: 'Always' },
  { value: 'capturing', label: 'While recording' },
  { value: 'never', label: 'Never' },
];
const VISIBILITY_HINTS: Record<HudVisibility, string> = {
  always: 'The pill rests on screen, ready for a click, and grows while you record.',
  capturing: 'Nothing on screen until you start. The pill shows while it records and for what came of it, then goes away.',
  never: 'Recording works from your shortcuts and the menu bar, with nothing on screen. The pill still comes up to ask about a meeting, and to say when something went wrong.',
};

type AgentHold = '0' | '120' | '300' | '900';
const AGENT_HOLDS: { value: AgentHold; label: string }[] = [
  { value: '0', label: 'Don’t wait' },
  { value: '120', label: '2 min' },
  { value: '300', label: '5 min' },
  { value: '900', label: '15 min' },
];

export function accountInitial(account: AccountInfo): string {
  return (account.name ?? account.email ?? '?').trim().charAt(0).toUpperCase() || '?';
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <Card title={title}><div className="ev-set-body">{children}</div></Card>;
}

function UpdatesCard() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState<'check' | 'install' | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void getAppInfo().then((info) => { if (info) setStatus(info.update); }).catch(() => {});
  }, []);
  const run = (kind: 'check' | 'install') => {
    setBusy(kind);
    setError(null);
    const task = kind === 'check'
      ? checkForUpdates().then((next) => { if (next) setStatus(next); })
      : installUpdate();
    void task
      .catch((e: unknown) => setError(errMsg(e, kind === 'check' ? 'Couldn’t check for updates.' : 'Couldn’t install the update.')))
      .finally(() => setBusy(null));
  };
  const line = !status ? '' : status.state === 'upToDate'
    ? `You're up to date (v${status.currentVersion}).`
    : status.state === 'available'
      ? `Eavesy ${status.version} is available. You have ${status.currentVersion}.`
      : status.state === 'installed'
        ? `Eavesy ${status.version} is installed. It takes effect the next time Eavesy starts.`
      : status.state === 'error'
        ? `Couldn't check for updates: ${status.message}`
        : `Eavesy ${status.currentVersion}`;
  return (
    <div className="flex items-center gap-2">
      <p role="status" className="ev-set-label min-w-0 flex-1">{error ?? line}</p>
      {status?.state === 'available' ? (
        <Button variant="primary" size="sm" disabled={busy !== null} loading={busy === 'install'} onClick={() => run('install')}>
          Install &amp; Relaunch
        </Button>
      ) : (
        <Button variant="outline" size="sm" disabled={busy !== null} loading={busy === 'check'} onClick={() => run('check')}>
          Check for Updates
        </Button>
      )}
    </div>
  );
}

function AccountCard({ account, connecting, onConnect, onCancelConnect, onDisconnect, onOpenWeb }: {
  account: AccountState;
  connecting: boolean;
  onConnect: () => void;
  onCancelConnect?: () => void;
  onDisconnect: () => void;
  onOpenWeb: () => void;
}) {
  if (account === undefined) {
    return <p className="ev-set-hint">Checking your account…</p>;
  }
  if (connecting) {
    return (
      <div className="flex items-center gap-3">
        <Loader2 className="ev-spin h-4 w-4 shrink-0 text-[var(--ev-ink-3)]" />
        <div className="min-w-0">
          <p className="ev-set-label">Waiting for you in the browser…</p>
          <p className="ev-set-hint">Click “Approve this Mac” on the page that opened. This updates on its own.</p>
        </div>
        {onCancelConnect && (
          <Button variant="outline" size="sm" className="ml-auto shrink-0" onClick={onCancelConnect}>Cancel</Button>
        )}
      </div>
    );
  }
  if (account === null) {
    return (
      <div className="flex flex-col gap-3">
        <div>
          <p className="ev-set-label">Not signed in</p>
          <p className="ev-set-hint">
            Sign in to get transcripts and summaries, and to see your captures on the web and your other devices.
          </p>
        </div>
        <Button variant="primary" size="sm" className="self-start" onClick={onConnect}>Sign in at eavesy.com</Button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3">
      <span className="ev-acct" data-size="lg" aria-hidden>
        {account.name || account.email ? accountInitial(account) : <UserRound size={20} strokeWidth={1.75} />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="ev-set-label truncate">
          {account.name ?? account.email ?? 'Eavesy account'}
        </p>
        <p className="ev-set-hint flex items-center gap-1 truncate">
          <Check className="h-3 w-3 shrink-0 text-[var(--ev-leaf)]" />
          {account.name && account.email ? account.email : 'Signed in on this Mac'}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <IconButton label="Open Eavesy on the web" icon={ArrowUpRight} onClick={onOpenWeb} />
        <IconButton label="Sign out on this Mac" icon={LogOut} onClick={onDisconnect} />
      </div>
    </div>
  );
}

const SPOTS: { value: LauncherPosition; label: string; className: string }[] = [
  { value: 'top_left', label: 'Top left', className: 'top-4 left-2' },
  { value: 'top_center', label: 'Top center', className: 'top-4 left-1/2 -translate-x-1/2' },
  { value: 'top_right', label: 'Top right', className: 'top-4 right-2' },
  { value: 'bottom_left', label: 'Bottom left', className: 'bottom-1 left-2' },
  { value: 'bottom_center', label: 'Bottom center', className: 'bottom-1 left-1/2 -translate-x-1/2' },
  { value: 'bottom_right', label: 'Bottom right', className: 'bottom-1 right-2' },
];

function PositionPicker({ value, custom, disabled, onPick }: {
  value: LauncherPosition;
  custom: boolean;
  disabled: boolean;
  onPick: (position: LauncherPosition) => void;
}) {
  const current = SPOTS.find((spot) => spot.value === value);
  return (
    <div className="flex flex-col items-center gap-2">
      <div
        role="radiogroup"
        aria-label="Control position"
        className="relative aspect-[16/10] w-full max-w-[240px] overflow-hidden rounded-[var(--ev-r-ctl)] bg-[var(--ev-well)] shadow-[0_0_0_1px_var(--ev-line)]"
      >
        <div className="h-2.5 w-full bg-[var(--ev-line)]" />
        {SPOTS.map((spot) => {
          const selected = !custom && spot.value === value;
          return (
            <button
              key={spot.value}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={spot.label}
              title={spot.label}
              disabled={disabled}
              onClick={() => onPick(spot.value)}
              className={cn(
                'group absolute flex h-6 w-[30%] items-center justify-center rounded-md transition-colors disabled:cursor-default',
                spot.className,
                selected ? 'bg-[var(--ev-coat-soft)]' : 'hover:bg-[var(--ev-hover)]',
              )}
            >
              <span
                className={cn(
                  'h-2.5 w-12 rounded-full transition-colors',
                  selected ? 'bg-[var(--ev-coat)]' : 'bg-[var(--ev-line-strong)] group-hover:bg-[var(--ev-ink-3)]',
                )}
              />
            </button>
          );
        })}
      </div>
      <p className="ev-set-hint">
        {custom ? 'You moved the control. Click a spot to snap it back.' : `${current?.label ?? 'Top center'}. Drag the control anywhere to fine-tune.`}
      </p>
    </div>
  );
}

/** Every permission with its state, then what Eavesy is connected to. Nothing hides behind a summary. */
function PermissionsPage({ permissions, checkingPermission, fnInUse, account, connecting, onRequestPermission, onOpenPrivacy, onRelaunch, onRunSetup, onConnect, onOpenAccount }: {
  permissions: Permissions | null;
  checkingPermission: SetupPermissionKind | null;
  fnInUse: boolean;
  account: AccountState;
  connecting: boolean;
  onRequestPermission: (kind: SetupPermissionKind) => Promise<boolean>;
  onOpenPrivacy: (pane: PrivacyPane) => void;
  onRelaunch: () => void;
  onRunSetup: () => void;
  onConnect: () => void;
  onOpenAccount: () => void;
}) {
  const used = permissionSpecs(fnInUse).filter((spec) => spec.need !== 'not-needed');
  const off = used.filter((spec) => isGranted(permissions, spec.kind) === false);
  const missingRequired = off.some((spec) => spec.need === 'required');
  const summary = !permissions
    ? 'Checking what’s turned on…'
    : !off.length
      ? `All ${used.length} permissions Eavesy uses are on.`
      : `${used.length - off.length} of ${used.length} on. ${missingRequired ? 'Eavesy can’t record until the microphone is on.' : `Off: ${off.map((spec) => spec.label).join(', ')}. Eavesy still works without ${off.length === 1 ? 'it' : 'them'}.`}`;
  return (
    <>
      <div className="ev-perm-summary" data-state={!permissions ? 'checking' : missingRequired ? 'warn' : off.length ? 'partial' : 'ok'} role="status">
        <StatusDisc status={!permissions ? 'checking' : missingRequired ? 'denied' : off.length ? 'pending' : 'granted'} />
        <p>{summary}</p>
      </div>
      <Card title="On this Mac">
        <PermissionChecklist
          permissions={permissions}
          checking={checkingPermission}
          fnInUse={fnInUse}
          onRequest={onRequestPermission}
          onOpenSettings={onOpenPrivacy}
          onRelaunch={onRelaunch}
        />
      </Card>
      <Card title="Connected">
        <div className="ev-perm">
          <StatusDisc status={account === undefined || connecting ? 'checking' : account ? 'granted' : 'pending'} />
          <div className="min-w-0">
            <div className="ev-perm-title">Eavesy account<span className="ev-perm-tag">optional</span></div>
            <p className="ev-perm-hint">
              {account
                ? `Signed in${account.email ? ` as ${account.email}` : ''}. Transcripts, summaries and sync across your devices are on.`
                : connecting
                  ? 'Waiting for you in the browser…'
                  : 'Not signed in. Recordings stay on this Mac, without cloud transcripts or sync.'}
            </p>
          </div>
          <div className="ev-perm-action">
            {account ? (
              <Button variant="ghost" size="sm" onClick={onOpenAccount}>Manage</Button>
            ) : account === null && !connecting ? (
              <Button variant="outline" size="sm" onClick={onConnect}>Sign in</Button>
            ) : null}
          </div>
        </div>
      </Card>
      <Card>
        <div className="ev-set-row">
          <p className="ev-set-hint min-w-0">Walk through sign-in, permissions and shortcuts again.</p>
          <Button variant="outline" size="sm" icon={RotateCcw} className="shrink-0" onClick={onRunSetup}>Run setup again</Button>
        </div>
      </Card>
    </>
  );
}

export function SettingsView({ standalone = false, section: shownSection, onSection, permissions, checkingPermission, onRequestPermission, onOpenPrivacy, onRelaunch, onRunSetup, fnInUse, account, connecting, onConnect, onCancelConnect, onDisconnect, onOpenWeb, onShortcutsChanged, onProjectsChanged, onBack, onOpenApp }: {
  standalone?: boolean;
  /** The section on screen, when the window decides it (another window can ask for one). */
  section?: SettingsSection;
  onSection?: (section: SettingsSection) => void;
  permissions: Permissions | null;
  checkingPermission: SetupPermissionKind | null;
  onRequestPermission: (kind: SetupPermissionKind) => Promise<boolean>;
  onOpenPrivacy: (pane: PrivacyPane) => void;
  onRelaunch: () => void;
  onRunSetup: () => void;
  fnInUse: boolean;
  account: AccountState;
  connecting: boolean;
  onConnect: () => void;
  onCancelConnect?: () => void;
  onDisconnect: () => void;
  onOpenWeb: () => void;
  onShortcutsChanged: () => void;
  onProjectsChanged?: () => void;
  /** Leaves settings: closes the window, or goes back in the panel. */
  onBack: () => void;
  /** In the Settings window: opens the Eavesy panel and closes Settings. */
  onOpenApp?: () => void;
}) {
  const [settings, setSettings] = useState<(Settings & { hud_frame?: unknown }) | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [loadingLocal, setLoadingLocal] = useState(true);
  const [ownSection, setOwnSection] = useState<SettingsSection>('shortcuts');
  const section = shownSection ?? ownSection;
  const setSection = (id: SettingsSection) => { setOwnSection(id); onSection?.(id); };
  const [openProject, setOpenProject] = useState<string | null>(null);
  // Loaded per account: after signing in here, and cleared on sign-out.
  const accountPrefs = useAccountPrefs(account ? account.email ?? account.name ?? 'signed-in' : null);
  const projects = useProjects(!!account, onProjectsChanged);
  const prompts = useSavedPrompts(!!account);
  const [openPrompt, setOpenPrompt] = useState<string | null>(null);
  const sections: { id: SettingsSection; group: SettingsGroup; label: string; icon: typeof SlidersHorizontal; hint: string }[] = [
    { id: 'shortcuts', group: 'shortcuts' as const, label: 'Shortcuts', icon: Keyboard, hint: 'Make Eavesy work the way you do.' },
    { id: 'capture', group: 'recording' as const, label: 'Capture', icon: SlidersHorizontal, hint: 'Recording, screenshots, and where things are saved.' },
    ...(isDesktop() ? [{ id: 'pill' as const, group: 'recording' as const, label: 'Pill', icon: RectangleHorizontal, hint: 'The floating control: when it shows, how it looks while you talk, and where it sits.' }] : []),
    { id: 'dictation', group: 'recording' as const, label: 'Dictation', icon: AudioLines, hint: 'How your words are written when Eavesy types them for you.' },
    { id: 'transcription', group: 'recording' as const, label: 'Transcription', icon: Languages, hint: 'The languages Eavesy listens for, and the AI models it uses.' },
    { id: 'dictionary', group: 'words' as const, label: 'Dictionary', icon: BookOpen, hint: 'Words to spell your way, words to swap for others, and snippets you can say.' },
    { id: 'prompts', group: 'words' as const, label: 'Prompts', icon: MessageSquareText, hint: 'Text you send often, ready to paste or to run as a slash command.' },
    { id: 'projects', group: 'words' as const, label: 'Projects', icon: FolderOpen, hint: 'Group recordings, words and dictation style by codebase, client or topic.' },
    { id: 'connections', group: 'connected' as const, label: 'Connections', icon: Cable, hint: 'AI model API keys, Google Calendar, and the AI apps that use Eavesy.' },
    ...(isDesktop() ? [{ id: 'agents' as const, group: 'connected' as const, label: 'Agent notifications', icon: BellRing, hint: 'What your Claude Code and Codex sessions and other agents tell you: on a card at the top right, and out loud when they need you.' }] : []),
    ...(isDesktop() ? [{ id: 'assistant' as const, group: 'connected' as const, label: 'Assistant', icon: MessageCircle, hint: 'How Eavesy talks, its voice, how much it does without asking, and what it did.' }] : []),
    ...(isDesktop() ? [{ id: 'machine' as const, group: 'connected' as const, label: 'This Mac', icon: Laptop, hint: 'Worktrees and processes your agent sessions left behind, and cleaning them up.' }] : []),
    { id: 'account', group: 'app' as const, label: 'Account', icon: UserRound, hint: 'Your account, connection, and app updates.' },
    { id: 'permissions', group: 'app' as const, label: 'Permissions', icon: ShieldCheck, hint: 'What Eavesy can use on this Mac, and what it’s connected to.' },
  ];
  const activeSection = sections.find((item) => item.id === section) ?? sections[0];
  const activePage = SETTINGS_GROUPS.find((group) => group.id === activeSection.group) ?? SETTINGS_GROUPS[0];
  const pageSections = sections.filter((item) => item.group === activePage.id);
  /** Whether section `id` is on the page on screen (its page shows all of its sections). */
  const onPage = (id: SettingsSection) => sections.find((item) => item.id === id)?.group === activePage.id;
  const paneRef = useRef<HTMLDivElement>(null);
  // Opening a section scrolls its page to it; the first one sits at the top.
  // The markup lists sections in the sidebar's order, so what is read and
  // tabbed through matches what is on screen.
  useEffect(() => {
    const pane = paneRef.current;
    const target = document.getElementById(`settings-${section}`);
    if (!pane || !target) return;
    const first = pane.querySelector('[role="region"]:not([hidden])') === target;
    pane.scrollTop = first ? 0 : Math.max(0, pane.scrollTop + target.getBoundingClientRect().top - pane.getBoundingClientRect().top - 8);
  }, [section]);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const shown = query.trim() ? sections.filter((item) => settingsMatch(query, item)) : sections;
  // ⌘F finds a setting, like in System Settings.
  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      // Only while the search field is on screen (the narrow layout hides it).
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f' && searchRef.current?.offsetParent) {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, []);
  const go = (id: SettingsSection) => { setQuery(''); setSection(id); if (id !== 'projects') setOpenProject(null); if (id !== 'prompts') setOpenPrompt(null); };
  const shortcuts = useShortcuts(onShortcutsChanged);
  const [positionBusy, setPositionBusy] = useState(false);
  const [positionError, setPositionError] = useState<string | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderStatus, setFolderStatus] = useState<string | null>(null);
  const [captionsBusy, setCaptionsBusy] = useState(false);
  const [speech, setSpeech] = useState<boolean | undefined>(permissions?.speech);
  const captionsOn = settings?.live_captions ?? true;
  const soundsOn = settings?.capture_sounds ?? true;
  const [soundsBusy, setSoundsBusy] = useState(false);
  const toggleSounds = (next: boolean) => {
    setSoundsBusy(true);
    setLocalError(null);
    void setCaptureSounds(next)
      .then(() => setSettings((current) => current ? { ...current, capture_sounds: next } : current))
      .catch(() => setLocalError('The recording sound preference couldn’t be saved. Try the switch again.'))
      .finally(() => setSoundsBusy(false));
  };
  const autoRecordOn = settings?.auto_record_meetings ?? true;
  const [autoRecordBusy, setAutoRecordBusy] = useState(false);
  const toggleAutoRecord = (next: boolean) => {
    setAutoRecordBusy(true);
    setLocalError(null);
    void setAutoRecordMeetings(next)
      .then(() => setSettings((current) => current ? { ...current, auto_record_meetings: next } : current))
      .catch(() => setLocalError('The meeting recording preference couldn’t be saved. Try the switch again.'))
      .finally(() => setAutoRecordBusy(false));
  };
  const snapshotsOn = settings?.snapshots ?? true;
  const [snapshotsBusy, setSnapshotsBusy] = useState(false);
  const toggleSnapshots = (next: boolean) => {
    setSnapshotsBusy(true);
    setLocalError(null);
    void setSnapshots(next)
      .then(() => setSettings((current) => current ? { ...current, snapshots: next } : current))
      .catch(() => setLocalError('The shared screens preference couldn’t be saved. Try the switch again.'))
      .finally(() => setSnapshotsBusy(false));
  };
  const agentsOn = settings?.agent_voice ?? false;
  const agentHold = String(settings?.agent_hold_secs ?? 300) as AgentHold;
  const [agentsBusy, setAgentsBusy] = useState(false);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const toggleAgents = (next: boolean) => {
    setAgentsBusy(true);
    setAgentsError(null);
    void setAgentVoice(next)
      .then(() => setSettings((current) => current ? { ...current, agent_voice: next } : current))
      .catch((error: unknown) => setAgentsError(errMsg(error, 'Couldn’t change that setting.')))
      .finally(() => setAgentsBusy(false));
  };
  const pickHold = (next: AgentHold) => {
    setAgentsError(null);
    void setAgentHold(Number(next))
      .then(() => setSettings((current) => current ? { ...current, agent_hold_secs: Number(next) } : current))
      .catch((error: unknown) => setAgentsError(errMsg(error, 'Couldn’t change how long sessions wait.')));
  };
  const codexOn = settings?.agent_codex ?? false;
  const toggleCodex = (next: boolean) => {
    setAgentsBusy(true);
    setAgentsError(null);
    void setAgentCodex(next)
      .then(() => setSettings((current) => current ? { ...current, agent_codex: next } : current))
      .catch((error: unknown) => setAgentsError(errMsg(error, 'Couldn’t change that setting.')))
      .finally(() => setAgentsBusy(false));
  };
  const speakFinished = settings?.agent_speak_finished ?? false;
  const toggleSpeakFinished = (next: boolean) => {
    setAgentsError(null);
    void setAgentSpeakFinished(next)
      .then(() => setSettings((current) => current ? { ...current, agent_speak_finished: next } : current))
      .catch((error: unknown) => setAgentsError(errMsg(error, 'Couldn’t change that setting.')));
  };
  const messagesOn = settings?.agent_messages ?? false;
  const [messagesBusy, setMessagesBusy] = useState(false);
  const [messagesNote, setMessagesNote] = useState<string | null>(null);
  const toggleMessages = (next: boolean) => {
    setMessagesBusy(true);
    setMessagesNote(null);
    void setAgentMessages(next)
      .then(() => setSettings((current) => current ? { ...current, agent_messages: next } : current))
      .catch((error: unknown) => setMessagesNote(errMsg(error, 'Couldn’t change that setting.')))
      .finally(() => setMessagesBusy(false));
  };
  const copyInstructions = () => {
    void copyText(AGENT_INSTRUCTIONS)
      .then(() => setMessagesNote('Copied. Paste it into a Claude project’s instructions or ChatGPT’s custom instructions.'))
      .catch(() => setMessagesNote('Couldn’t copy the instructions.'));
  };
  const savedLines = settings?.hud_preview_lines;
  const previewLines: HudPreviewLines = savedLines === 1 || savedLines === 2 || savedLines === 4 || savedLines === 8 ? savedLines : 0;
  const opacity = settings?.hud_opacity ?? (settings?.hud_translucent === false ? 100 : 64);
  const translucent = opacity < 100;
  const tint: HudTint = HUD_TINTS.find((known) => known === settings?.hud_tint) ?? 'auto';
  const visibility: HudVisibility = settings?.hud_quiet ? 'never' : settings?.hud_hidden ? 'capturing' : 'always';
  // The nearest level on offer, for a value saved by hand or by an older build.
  const opacityLevel = OPACITY_OPTIONS.reduce((best, option) => Math.abs(Number(option.value) - opacity) < Math.abs(Number(best.value) - opacity) ? option : best).value;
  const fastWords = settings?.fast_live_words ?? true;
  const resultPreview = settings?.hud_result_preview ?? false;
  const [lookError, setLookError] = useState<string | null>(null);
  const changeLook = (lines: HudPreviewLines, see: boolean, fast?: boolean, preview?: boolean) => {
    setLookError(null);
    setSettings((current) => current ? { ...current, hud_preview_lines: lines, hud_translucent: see, fast_live_words: fast ?? current.fast_live_words, hud_result_preview: preview ?? current.hud_result_preview } : current);
    void setHudLook(lines, see, fast, preview).catch((error: unknown) => {
      setLookError(errMsg(error, 'Couldn’t change how the recording looks.'));
      // Show what is actually saved, whichever change failed.
      void getSettings().then((saved) => setSettings((current) => current && saved
        ? { ...current, hud_preview_lines: saved.hud_preview_lines, hud_translucent: saved.hud_translucent, fast_live_words: saved.fast_live_words, hud_result_preview: saved.hud_result_preview }
        : current)).catch(() => {});
    });
  };
  /** Saves one pill setting, shown at once and put back to what is saved if it didn't take. */
  const changePill = (shown: Partial<Settings>, save: () => Promise<void>) => {
    setLookError(null);
    setSettings((current) => current ? { ...current, ...shown } : current);
    void save().catch((error: unknown) => {
      setLookError(errMsg(error, 'Couldn’t change the pill.'));
      void getSettings().then((saved) => setSettings((current) => current && saved
        ? { ...current, hud_tint: saved.hud_tint, hud_opacity: saved.hud_opacity, hud_translucent: saved.hud_translucent, hud_compact: saved.hud_compact, hud_hidden: saved.hud_hidden, hud_quiet: saved.hud_quiet }
        : current)).catch(() => setLookError('Couldn’t change the pill, or read back what is saved. What you see here may not be saved.'));
    });
  };
  const [shotFolder, setShotFolder] = useState<string | null>(null);
  const [shotsBusy, setShotsBusy] = useState(false);
  const [shotsError, setShotsError] = useState<string | null>(null);
  const shotsOn = settings?.add_screenshots ?? true;

  useEffect(() => { void getScreenshotFolder().then(setShotFolder); }, []);

  const toggleScreenshots = (next: boolean) => {
    setShotsBusy(true);
    setShotsError(null);
    void setAutoImportScreenshots(next)
      .then(() => setSettings((current) => current ? { ...current, add_screenshots: next } : current))
      .catch((error: unknown) => setShotsError(errMsg(error, 'Couldn’t change that setting.')))
      .finally(() => setShotsBusy(false));
  };

  const [excluded, setExcluded] = useState<string | null>(null);
  const clipsOn = settings?.clipboard_history ?? true;
  const [clipsBusy, setClipsBusy] = useState(false);
  const [clipsError, setClipsError] = useState<string | null>(null);
  const [clipsNote, setClipsNote] = useState<string | null>(null);
  const [clipsConfirming, setClipsConfirming] = useState(false);
  const toggleClipboard = (next: boolean) => {
    setClipsBusy(true);
    setClipsError(null);
    setClipsNote(null);
    void setClipboardHistory(next)
      .then(() => setSettings((current) => current ? { ...current, clipboard_history: next } : current))
      .catch((error: unknown) => setClipsError(errMsg(error, 'Couldn’t change that setting.')))
      .finally(() => setClipsBusy(false));
  };
  const clearClipboard = () => {
    setClipsBusy(true);
    setClipsError(null);
    void clearClipboardHistory()
      .then(() => setClipsNote('Cleared.'))
      .catch((error: unknown) => setClipsError(errMsg(error, 'Couldn’t clear it.')))
      .finally(() => { setClipsBusy(false); setClipsConfirming(false); });
  };

  const [modeBusy, setModeBusy] = useState(false);
  const [modeError, setModeError] = useState('');
  const [sizing, setSizing] = useState(false);
  const [usage, setUsage] = useState('');
  const delivery = settings?.delivery_mode ?? 'polished';
  const changeDelivery = (mode: DeliveryMode) => {
    setModeBusy(true);
    setModeError('');
    void setDeliveryMode(mode)
      .then(() => setSettings(s => s ? { ...s, delivery_mode: mode } : s))
      .catch(() => setModeError('Couldn’t save that preference. Try again.'))
      .finally(() => setModeBusy(false));
  };
  const typeLive = settings?.type_as_you_talk ?? false;
  const [typeLiveBusy, setTypeLiveBusy] = useState(false);
  const [typeLiveError, setTypeLiveError] = useState<string | null>(null);
  const toggleTypeLive = (next: boolean) => {
    setTypeLiveBusy(true);
    setTypeLiveError(null);
    void setTypeAsYouTalk(next)
      .then(() => setSettings((current) => current ? { ...current, type_as_you_talk: next } : current))
      .catch((error: unknown) => setTypeLiveError(errMsg(error, 'Couldn’t change that setting.')))
      .finally(() => setTypeLiveBusy(false));
  };

  const toggleCaptions = (next: boolean) => {
    setCaptionsBusy(true);
    setLocalError(null);
    void setLiveCaptions(next)
      .then(async () => {
        setSettings((current) => current ? { ...current, live_captions: next } : current);
        // Turning captions on is when Speech Recognition is asked for.
        if (next) setSpeech((await checkPermissions({ needScreen: false, needSpeech: true }))?.speech);
      })
      .catch(() => setLocalError('The live captions preference couldn’t be saved. Try the switch again.'))
      .finally(() => setCaptionsBusy(false));
  };

  const loadLocal = useCallback(async () => {
    setLoadingLocal(true);
    setLocalError(null);
    const current = await getSettings();
    if (current) setSettings(current);
    else setLocalError('Preferences on this Mac couldn’t be loaded. Try again.');
    setLoadingLocal(false);
  }, []);
  useEffect(() => { void loadLocal(); }, [loadLocal]);

  const pickPosition = (position: LauncherPosition) => {
    setPositionBusy(true);
    setPositionError(null);
    void setLauncherPosition(position)
      .then(() => setSettings((current) => current ? { ...current, launcher_position: position, hud_frame: null } : current))
      .catch((error: unknown) => setPositionError(errMsg(error, 'Couldn’t change position.')))
      .finally(() => setPositionBusy(false));
  };

  const folder = settings?.recordings_root ?? '~/Eavesy/Recordings';
  const signInFirst = (what: string) => (
    <div className="ev-signin-note">
      <p className="ev-set-hint">Sign in to {what}. These settings live in your Eavesy account and follow you to every device.</p>
      <Button variant="outline" size="sm" onClick={() => go('account')}>Go to Account</Button>
    </div>
  );

  return (
    <div className="ev-preferences" data-standalone={standalone}>
      {/* On the Mac the title bar carries Back and the title. */}
      {!isDesktop() && !standalone && (
        <div className="flex shrink-0 items-center gap-2 px-3 pb-1 pt-3">
          <IconButton label="Back" title="Back (esc)" icon={ArrowLeft} onClick={onBack} />
          <h2 className="ev-set-label">Settings</h2>
        </div>
      )}

      <div className="ev-settings-layout">
        <nav className="ev-settings-nav" aria-label="Settings sections">
          {standalone && <div className="ev-settings-drag" data-tauri-drag-region />}
          {onOpenApp && (
            <button type="button" className="ev-settings-back" onClick={onOpenApp}>
              <ArrowLeft size={15} strokeWidth={1.9} aria-hidden />Back to Eavesy
            </button>
          )}
          <div className="ev-settings-nav-title"><Mascot state="idle" size={22} />Settings</div>
          <label className="ev-settings-search">
            <Search size={14} strokeWidth={1.75} aria-hidden />
            <input
              ref={searchRef}
              type="search"
              placeholder="Search settings"
              aria-label="Search settings"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && shown[0]) go(shown[0].id);
                if (event.key === 'Escape' && query) { event.preventDefault(); setQuery(''); }
              }}
            />
          </label>
          {!shown.length && <p className="ev-settings-nav-empty">No settings match “{query.trim()}”.</p>}
          {!query.trim() && (
            <div className="ev-settings-group" role="group" aria-label="Settings pages">
              {SETTINGS_GROUPS.filter((group) => sections.some((item) => item.group === group.id)).map(({ id, label, icon: Icon }) => (
                <button key={id} type="button" data-group={id} aria-current={activePage.id === id ? 'page' : undefined} onClick={() => go(sections.find((item) => item.group === id)!.id)}>
                  <span className="ev-settings-tile" aria-hidden><Icon size={14} strokeWidth={2} /></span>{label}
                </button>
              ))}
            </div>
          )}
          {query.trim() && SETTINGS_GROUPS.map((group) => {
            const items = shown.filter((item) => item.group === group.id);
            if (!items.length) return null;
            return (
              <div key={group.id} className="ev-settings-group" data-group={group.id} role="group" aria-labelledby={`settings-group-${group.id}`}>
                <h2 id={`settings-group-${group.id}`}>{group.label}</h2>
                {items.map(({ id, label, icon: Icon }) => (
                  <button key={id} type="button" aria-current={section === id ? 'page' : undefined} aria-controls={`settings-${id}`} onClick={() => go(id)}>
                    <span className="ev-settings-tile" aria-hidden><Icon size={14} strokeWidth={2} /></span>{label}
                  </button>
                ))}
              </div>
            );
          })}
          <p className="ev-settings-nav-foot">Changes save as you make them.</p>
        </nav>
        <div className="ev-settings-pane">
          <header className="ev-settings-heading" data-group={activePage.id} data-tauri-drag-region={standalone || undefined}>
            <span className="ev-settings-tile" data-size="lg" aria-hidden><activePage.icon size={19} strokeWidth={1.9} /></span>
            <div className="min-w-0 flex-1">
              <h1>{activePage.label}</h1>
              <p>{activePage.hint}</p>
            </div>
          </header>
          {pageSections.length > 1 && (
            <nav className="ev-settings-jump" aria-label={`${activePage.label} sections`} data-group={activePage.id}>
              {pageSections.map(({ id, label }) => (
                <button key={id} type="button" aria-current={section === id ? 'location' : undefined} onClick={() => go(id)}>{label}</button>
              ))}
            </nav>
          )}
          <div className="ev-settings" ref={paneRef} data-stacked={pageSections.length > 1 || undefined}>
        {loadingLocal && <p role="status" className="ev-set-hint">Loading Mac preferences…</p>}
        {localError && <div role="alert" className="ev-settings-feedback"><p>{localError}</p>{!settings && <Button variant="outline" size="sm" loading={loadingLocal} onClick={() => void loadLocal()}>Retry</Button>}</div>}
        <div id="settings-account" role="region" aria-label="Account" hidden={!onPage('account')}>
        <Section title="Account">
          <AccountCard account={account} connecting={connecting} onConnect={onConnect} onCancelConnect={onCancelConnect} onDisconnect={onDisconnect} onOpenWeb={onOpenWeb} />
        </Section>

        </div>
        <div id="settings-capture" role="region" aria-label="Capture" data-label="Capture" hidden={!onPage('capture')}>
        {isDesktop() && (
          <Section title="Meetings">
            <Switch
              checked={autoRecordOn}
              onCheckedChange={toggleAutoRecord}
              disabled={!settings || autoRecordBusy}
              label="Record my meetings automatically"
              hint={autoRecordOn
                ? 'When a call starts, Eavesy counts down 10 seconds and records unless you choose Don’t record. It stops about a minute and a half after the call ends, or when you press Stop.'
                : 'When a call starts, Eavesy asks before recording.'}
            />
            <Switch
              checked={snapshotsOn}
              onCheckedChange={toggleSnapshots}
              disabled={!settings || snapshotsBusy}
              label="Keep shared screens"
              hint="While a meeting records, Eavesy saves a picture each time shared slides, charts or designs change, and files it in the transcript. Needs Screen Recording."
            />
          </Section>
        )}

        {isDesktop() && (
          <Section title="Sounds">
            <Switch
              checked={soundsOn}
              onCheckedChange={toggleSounds}
              disabled={!settings || soundsBusy}
              label="Play a sound when recording starts and stops"
              hint="A quiet tick as the mic goes live, and a pop when it stops."
            />
          </Section>
        )}

        {isDesktop() && (
          <Section title="Live captions">
            <Switch
              checked={captionsOn}
              onCheckedChange={toggleCaptions}
              disabled={!settings || captionsBusy}
              label="Show captions while recording"
              hint="Transcribed on this Mac as you speak. The cloud transcript replaces them."
            />
            {captionsOn && (speech ?? permissions?.speech) === false && (
              <p className="ev-set-hint mt-2">
                Speech Recognition is off for Eavesy, so there are no captions and dictation waits for the cloud.{' '}
                <button type="button" onClick={() => onOpenPrivacy('speech')} className="ev-link">Open System Settings</button>
              </p>
            )}
          </Section>
        )}

        <Section title="Recordings folder">
          <div className="flex items-center gap-2">
            <p className="ev-set-path flex-1" title={folder}>{folder}</p>
            <Button
              variant="outline"
              size="sm"
              icon={FolderOpen}
              loading={folderBusy}
              disabled={folderBusy || sizing}
              onClick={() => {
                setFolderBusy(true);
                setFolderStatus(null);
                void chooseRecordingsFolder(settings?.recordings_root)
                  .then((root) => {
                    if (!root) return;
                    setSettings((current) => current ? { ...current, recordings_root: root } : current);
                    setUsage('');
                    setFolderStatus('New recordings will be saved here. Existing ones stay put.');
                  })
                  .catch((error: unknown) => setFolderStatus(errMsg(error, 'Couldn’t change the recordings folder.')))
                  .finally(() => setFolderBusy(false));
              }}
            >
              Change
            </Button>
          </div>
          {isDesktop() && <Row label="Storage in this folder" hint={usage || 'Includes audio, video, transcripts and images.'}>
            <Button variant="outline" size="sm" loading={sizing} disabled={folderBusy || sizing} onClick={() => {
              setSizing(true);
              void recordingBytes().then(bytes => setUsage(bytes >= 1e9
                ? (bytes / 1e9).toFixed(2) + ' GB' : (bytes / 1e6).toFixed(2) + ' MB'))
                .catch(() => setUsage('Couldn’t read this folder. Check its permissions.'))
                .finally(() => setSizing(false));
            }}>Check size</Button>
          </Row>}
          {folderStatus ? <p role="status" className="ev-set-hint mt-2">{folderStatus}</p> : null}
        </Section>

        {isDesktop() && (
          <Section title="Screenshots">
            <Switch
              checked={shotsOn}
              onCheckedChange={toggleScreenshots}
              disabled={!settings || shotsBusy}
              label="Add macOS screenshots automatically"
              hint={shotFolder
                ? `New screenshots saved to ${shotFolder} are copied into Eavesy. The originals stay where they are.`
                : 'New macOS screenshots are copied into Eavesy. The originals stay where they are.'}
            />
            {shotsError ? <p role="alert" className="ev-set-hint mt-2 text-[var(--ev-warn-ink)]">{shotsError}</p> : null}
          </Section>
        )}

        {isDesktop() && (
          <Section title="Clipboard">
            <Switch
              checked={clipsOn}
              onCheckedChange={toggleClipboard}
              disabled={!settings || clipsBusy}
              label="Keep clipboard history"
              hint="What you copy is kept on this Mac for 90 days, so you can paste it again. It never leaves this Mac, and passwords copied from a password manager are skipped."
            />
            {settings && <Row label="Skip copies while these apps are active" hint="Enter app names separated by commas. Unknown or changing focus can skip copies. Rapid switches can still be missed. Turn history off for sensitive work.">
              <label className="ev-kb-search"><input aria-label="Excluded clipboard apps" placeholder="Mail, Messages"
                value={excluded ?? settings.clipboard_exclusions?.join(', ') ?? ''} onChange={event => setExcluded(event.target.value)} disabled={clipsBusy} /></label>
              <Button size="sm" disabled={excluded === null || clipsBusy} onClick={() => {
                setClipsBusy(true);
                void setClipboardExclusions(excluded ?? '').then(names => {
                  setSettings(current => current && { ...current, clipboard_exclusions: names });
                  setExcluded(null);
                  setClipsNote('Clipboard exclusions saved.');
                }).catch(() => setClipsNote('Couldn’t save clipboard exclusions.')).finally(() => setClipsBusy(false));
              }}>Save</Button>
            </Row>}
            <div className="mt-2 flex items-center gap-3">
              {clipsConfirming ? (
                <>
                  <p className="ev-set-hint flex-1">Everything you copied is removed from Eavesy. This can’t be undone.</p>
                  <Button variant="quiet" size="sm" disabled={clipsBusy} onClick={() => setClipsConfirming(false)}>Cancel</Button>
                  <Button variant="primary" size="sm" loading={clipsBusy} onClick={clearClipboard}>Clear</Button>
                </>
              ) : (
                <>
                  <Button variant="quiet" size="sm" disabled={clipsBusy} onClick={() => { setClipsNote(null); setClipsConfirming(true); }}>Clear clipboard history</Button>
                  {clipsNote ? <p role="status" className="ev-set-hint">{clipsNote}</p> : null}
                </>
              )}
            </div>
            {clipsError ? <p role="alert" className="ev-set-hint mt-2 text-[var(--ev-warn-ink)]">{clipsError}</p> : null}
          </Section>
        )}

        </div>
        {isDesktop() && (
        <div id="settings-pill" role="region" aria-label="Pill" data-label="Pill" hidden={!onPage('pill')}>
          <div className="ev-pill-stage" aria-hidden>
            <span className="ev-pill-sample" data-tint={tint} style={{ '--pill-alpha': opacity / 100 } as CSSProperties}>
              <i /><b>0:12</b><em /><span>Stop</span>
            </span>
          </div>
          <Section title="When it shows">
            <Row label="Show the pill" hint={VISIBILITY_HINTS[visibility]}>
              <Segmented label="When the pill is on screen" size="sm" value={visibility} options={VISIBILITY_OPTIONS}
                onChange={(next) => changePill({ hud_hidden: next !== 'always', hud_quiet: next === 'never' }, () => setHudVisibility(next))} />
            </Row>
          </Section>
          <Section title="Look">
            <Row label="Style" hint="Command bar puts quick notes, active sessions, screenshots and clipboard one click away. Compact keeps the smaller resting pill.">
              <Segmented
                label="Floating bar style"
                size="sm"
                value={settings?.hud_compact ? 'compact' : 'bar'}
                options={[{ value: 'bar', label: 'Command bar' }, { value: 'compact', label: 'Compact pill' }]}
                onChange={(next) => changePill({ hud_compact: next === 'compact' }, () => setHudStyle({ compact: next === 'compact' }))}
              />
            </Row>
            <Row label="Colour" hint={TINT_LABELS[tint]}>
              <div role="radiogroup" aria-label="Pill colour" className="ev-pill-swatches">
                {HUD_TINTS.map((option) => (
                  <button key={option} type="button" role="radio" aria-checked={option === tint} aria-label={TINT_LABELS[option]} title={TINT_LABELS[option]}
                    disabled={!settings} data-tint={option} className="ev-pill-swatch"
                    onClick={() => changePill({ hud_tint: option }, () => setHudStyle({ tint: option }))} />
                ))}
              </div>
            </Row>
            <Row label="Transparency" hint="How much of the screen shows through. A screen recording’s controls stay solid.">
              <Select label="How see-through the pill is" value={opacityLevel} options={OPACITY_OPTIONS} disabled={!settings}
                onChange={(next) => changePill({ hud_opacity: Number(next), hud_translucent: Number(next) < 100 }, () => setHudStyle({ opacity: Number(next) }))} />
            </Row>
          </Section>
          <Section title="While you talk">
            <Row label="Live words" hint={captionsOn ? 'What you say, under the timer, as you say it. 8 lines keeps the most of it in view, and scrolls.' : 'Off while live captions are off (Capture → Live captions).'}>
              <Select label="Lines of live words while recording" value={String(previewLines)} options={PREVIEW_OPTIONS} disabled={!settings || !captionsOn} onChange={next => changeLook(Number(next) as HudPreviewLines, translucent)} />
            </Row>
            <Switch checked={fastWords} disabled={!settings} onCheckedChange={next => changeLook(previewLines, translucent, next)} label="Faster live words" hint="Shows words about a second sooner. Turn off if live words look jumpy or your Mac runs hot." />
            <Switch
              checked={typeLive}
              onCheckedChange={toggleTypeLive}
              disabled={!settings || typeLiveBusy}
              label="Type as I talk"
              hint="Your words appear where your cursor is as you say them, then tidy up when you stop. Also on the pill while you record, under how it’s written."
            />
          </Section>
          <Section title="When it’s done">
            <Switch checked={resultPreview} disabled={!settings} onCheckedChange={next => changeLook(previewLines, translucent, undefined, next)} label="Show the words when it's done" hint="After a dictation, the words open under the pill so you can fix them or change the tone. Off: just a Pasted stamp." />
          </Section>
          <Section title="Position">
            <PositionPicker
              value={settings?.launcher_position ?? 'bottom_center'}
              custom={!!settings?.hud_frame}
              disabled={!settings || positionBusy}
              onPick={pickPosition}
            />
            {positionError ? <p role="alert" className="ev-set-hint mt-2 text-center text-[var(--ev-warn-ink)]">{positionError}</p> : null}
          </Section>
          {(lookError || typeLiveError) && <p role="alert" className="ev-set-hint">{lookError ?? typeLiveError}</p>}
        </div>
        )}
        <div id="settings-dictation" role="region" aria-label="Dictation" data-label="Dictation" hidden={!onPage('dictation')}>
          {isDesktop() && <Section title="Performance">
            <Row label="Dictation speed" hint={{
              instant: 'Use on-device words and local corrections. If speech is unclear, save without pasting. Recording sync is unchanged.',
              balanced: 'Allow up to 0.9 seconds for AI cleanup. Recognition may take longer.',
              polished: 'Wait for your full writing style and formatting. Cleanup can take up to 8 seconds.',
            }[delivery]}>
              <Select label="Dictation speed" value={delivery} disabled={!settings || modeBusy} onChange={changeDelivery}
                options={[{ value: 'instant', label: 'Instant' }, { value: 'balanced', label: 'Balanced' }, { value: 'polished', label: 'Polished' }]} />
            </Row>
            {delivery === 'instant' && (speech ?? permissions?.speech) === false &&
              <p role="alert" className="ev-set-hint">Enable Speech Recognition to paste on-device words.</p>}
            {modeError && <p role="alert" className="ev-set-hint">{modeError}</p>}
            <Switch label="Save battery during transcription" checked={!fastWords} disabled={!settings}
              hint="Turn off the faster preview. Live words may appear about a second later."
              onCheckedChange={on => changeLook(previewLines, translucent, !on)} />
          </Section>}
          {isDesktop() && settings?.writing && <Section title="Writing on this device">
            <WritingSettings initial={settings.writing} instant={delivery === 'instant'} />
          </Section>}
          {account
            ? <DictationCard account={accountPrefs} projects={projects} onOpenProject={(id) => { setOpenProject(id); setSection('projects'); }} />
            : signInFirst('choose how dictation is written')}
          {isDesktop() && (
            <Section title="While you talk">
              <Switch
                checked={typeLive}
                onCheckedChange={toggleTypeLive}
                disabled={!settings || typeLiveBusy}
                label="Type as I talk"
                hint="Your words appear where your cursor is as you say them, then tidy up when you stop. Apps Eavesy can’t read back still get the words at the end."
              />
              {typeLiveError && <p role="alert" className="ev-set-hint">{typeLiveError}</p>}
            </Section>
          )}
        </div>
        <div id="settings-transcription" role="region" aria-label="Transcription" data-label="Transcription" hidden={!onPage('transcription')}>
          {account ? <LanguagesCard account={accountPrefs} /> : signInFirst('choose the languages Eavesy listens for')}
          {account ? <ModelsCard account={accountPrefs} /> : null}
        </div>
        <div id="settings-dictionary" role="region" aria-label="Dictionary" data-label="Dictionary" hidden={!onPage('dictionary')}>
          {account ? <><WordsCard account={accountPrefs} /><DictionarySettings active={onPage('dictionary')} /><SnippetsSettings /></> : signInFirst('keep a dictionary')}
        </div>
        <div id="settings-prompts" role="region" aria-label="Prompts" data-label="Prompts" hidden={!onPage('prompts')}>
          {account
            ? <PromptsSettings state={prompts} open={openPrompt} onOpen={setOpenPrompt} onOpenConnections={() => go('connections')} active={onPage('prompts')} />
            : signInFirst('save prompts')}
        </div>
        <div id="settings-projects" role="region" aria-label="Projects" data-label="Projects" hidden={!onPage('projects')}>
          {account
            ? <ProjectsSettings account={accountPrefs.prefs} state={projects} open={openProject} onOpen={setOpenProject} onOpenDictation={() => go('dictation')} />
            : signInFirst('make projects')}
        </div>

        <div id="settings-connections" role="region" aria-label="Connections" data-label="Connections" hidden={!onPage('connections')}>
          {isDesktop() ? <LocalMcpCard active={onPage('connections')} /> : null}
          {account ? <AiProvidersCard account={accountPrefs} /> : signInFirst('connect OpenAI, Gemini, Anthropic, or OpenRouter API keys')}
          <ConnectionsSettings signedIn={!!account} active={onPage('connections')} />
        </div>

        <div id="settings-agents" role="region" aria-label="Agent notifications" data-label="Agent notifications" hidden={!onPage('agents')}>
            {isDesktop() && (
              <>
              <Section title="Claude Code and Codex sessions">
                <div className="ev-set-row flex-col">
                  <Switch
                    checked={agentsOn}
                    onCheckedChange={toggleAgents}
                    disabled={!settings || agentsBusy}
                    label="Tell me when a Claude Code session finishes or needs you"
                    hint="A card at the top right names the session (its folder, branch and app) and what it needs, and suggests a reply. When it asks to use a tool or asks you a question, you can answer on the card. Nothing is sent until you press a button or say “send it”."
                  />
                  <details className="ev-conn-about">
                    <summary>How it works</summary>
                    <p className="ev-set-hint">Eavesy adds hooks to Claude Code on this Mac. Right after it reads out a question, your next dictation (started while it’s talking or up to 30 seconds after) answers that question instead of typing into your app: say “send it”, “later” or “dismiss”, or say your own reply and Eavesy reads it back before sending. When Claude asks to use a tool, the card shows exactly what it would do, with Allow once, Deny, and Claude’s own “always allow” rule when it offers one. Only a click on the card allows a tool, never your voice, and Claude’s own prompt stays open, so you can answer in either place. What it asks to run stays on this Mac. When you’re signed in, each session’s last message and your prompt go to Eavesy’s cloud, where Anthropic’s Claude writes the summary and suggestion.</p>
                  </details>
                  {agentsOn && (
                    <div className="mt-3">
                      <Switch
                        checked={codexOn}
                        onCheckedChange={toggleCodex}
                        disabled={!settings || agentsBusy}
                        label="Codex sessions too"
                        hint="Codex asks you to trust Eavesy’s hooks the next time you open it, and they do nothing until you do. Codex waits up to a minute for your answer on the card, then asks you itself."
                      />
                    </div>
                  )}
                  {agentsOn && (
                    <div className="mt-3">
                      <Switch
                        checked={speakFinished}
                        onCheckedChange={toggleSpeakFinished}
                        disabled={!settings}
                        label="Also say it out loud when a session finishes"
                        hint="Off: Eavesy only speaks when a session needs you, and finished sessions just show on the card. Several at once are said as one line."
                      />
                    </div>
                  )}
                  {agentsOn && (
                    <div className="mt-3">
                      <Segmented label="How long a finished session waits for your reply" value={agentHold} onChange={pickHold} options={AGENT_HOLDS} size="sm" />
                      <p className="ev-set-hint mt-2">While it waits, the session looks busy in Claude. Press Esc there to take it back.</p>
                    </div>
                  )}
                  {agentsError && <p className="ev-set-hint mt-2">{agentsError}</p>}
                </div>
              </Section>
              <Section title="Messages from your agents">
                <div className="ev-set-row flex-col">
                  <Switch
                    checked={messagesOn}
                    onCheckedChange={toggleMessages}
                    disabled={!settings || !account || messagesBusy}
                    label="Show and say what your agents send you"
                    hint={account ? 'Messages and questions from agents connected over MCP, at the top right of your screen.' : 'Sign in first: messages come through your Eavesy account.'}
                  />
                  <details className="ev-conn-about">
                    <summary>How it works</summary>
                    <p className="ev-set-hint">Agents tell you when they finish (send_to_human) or ask you something (ask_human). This Mac checks your Eavesy account every few seconds, shows each message and reads it aloud. Your typed answer goes back only to the agent that asked, as text: it never approves anything.</p>
                  </details>
                  {messagesOn && (
                    <div className="mt-3">
                      <p className="ev-set-hint">So Claude or ChatGPT knows to use it, paste these instructions into a project or custom instructions.</p>
                      <Button variant="outline" size="sm" className="mt-2" onClick={copyInstructions}>Copy instructions</Button>
                    </div>
                  )}
                  {messagesNote && <p className="ev-set-hint mt-2">{messagesNote}</p>}
                </div>
              </Section>
              </>
            )}
        </div>

        {isDesktop() && (
          <>
          <div id="settings-assistant" role="region" aria-label="Assistant" data-label="Assistant" hidden={!onPage('assistant')}>
            {account ? <ModelsCard account={accountPrefs} /> : null}
            <AssistantSettings active={onPage('assistant')} settings={settings} onSettings={(change) => setSettings((current) => current ? { ...current, ...change(current) } : current)} />
          </div>
          <div id="settings-machine" role="region" aria-label="This Mac" data-label="This Mac" hidden={!onPage('machine')}>
            <MachineSettings active={onPage('machine')} />
          </div>
          </>
        )}

        <div id="settings-shortcuts" role="region" aria-label="Shortcuts" data-label="Shortcuts" hidden={!onPage('shortcuts')}>
          <ShortcutsPanel shortcuts={shortcuts} />
        </div>
        <div id="settings-permissions" role="region" aria-label="Permissions" data-label="Permissions" hidden={!onPage('permissions')}>
        {isDesktop() && (
          <PermissionsPage
            permissions={permissions}
            checkingPermission={checkingPermission}
            fnInUse={fnInUse}
            account={account}
            connecting={connecting}
            onRequestPermission={onRequestPermission}
            onOpenPrivacy={onOpenPrivacy}
            onRelaunch={onRelaunch}
            onRunSetup={onRunSetup}
            onConnect={onConnect}
            onOpenAccount={() => go('account')}
          />
        )}

        </div>
        <div hidden={!onPage('account')}>
        {isDesktop() && (
          <Section title="Updates">
            <UpdatesCard />
          </Section>
        )}
          </div>
          </div>
        </div>
      </div>
    </div>
  );
}


const workspaceDestinations = {
  cursor: 'Merge this entry into ~/.cursor/mcp.json.',
  openclaw: 'Merge this server under mcp.servers in your OpenClaw config.',
  claude: 'Merge the server into Claude Code’s .mcp.json or Claude Desktop’s config.',
  gemini: 'Merge the server into ~/.gemini/settings.json.',
  codex: 'Add the server entry to ~/.codex/config.toml.',
};

const agentNames: Record<AgentDefault['id'],string> = {
  codex: 'Codex', claude: 'Claude Code', 'claude-app': 'Claude app', gemini: 'Gemini CLI', cursor: 'Cursor', openclaw: 'OpenClaw',
};

/** Where an agent's setup stands, in a word or two, and what its button does. */
function agentState(agent: AgentDefault, allowed: boolean): { hint: string; action: 'enable' | 'remove' | null; label: string } {
  if (agent.problem) return { hint: agent.problem, action: agent.configured ? 'remove' : null, label: 'Remove' };
  if (agent.ready) {
    // One set up by hand is ready without being Eavesy's to remove.
    return { hint: allowed ? 'Ready' : 'Added, but Workspace access is off', action: agent.configured ? 'remove' : null, label: 'Remove' };
  }
  return agent.configured ? { hint: 'Needs a repair', action: 'enable', label: 'Repair' } : { hint: 'Not set up', action: 'enable', label: 'Set up' };
}

/** The agents found on this Mac, one row each, and what they need to work with Eavesy. */
function AgentSetup({ active, allowed, onAllowed }: { active: boolean; allowed: boolean; onAllowed: (allowed: boolean) => void }) {
  const [agents, setAgents] = useState<AgentDefault[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [turnOnError, setTurnOnError] = useState('');

  // Setup can change outside Eavesy, so it's read again each time you come back.
  useEffect(() => {
    if (!active) return;
    let live = true;
    const read = () => void configureAgents('status', [])
      .then((found) => { if (live) setAgents(found); })
      .catch(() => { if (live) setMessage('Couldn’t look for agents. Reopen Settings to try again.'); });
    read();
    window.addEventListener('focus', read);
    return () => { live = false; window.removeEventListener('focus', read); };
  }, [active]);

  const run = async (action: 'enable' | 'remove', ids: AgentDefault['id'][]) => {
    setBusy(true);
    setMessage('');
    try {
      const result = await configureAgents(action, ids);
      setAgents(result);
      const done = result.filter((agent) => ids.includes(agent.id) && !agent.problem);
      if (action === 'enable' && done.length && !allowed) {
        await setWorkspaceStdio(true);
        onAllowed(true);
      }
      const names = new Intl.ListFormat('en').format(done.map((agent) => (agent.id === 'claude-app' ? 'the Claude app' : agentNames[agent.id])));
      if (names && action === 'remove') setMessage(`Removed from ${names}. Restart it to finish.`);
      else if (names) {
        // Claude's app reaches your notes through its own connector instead.
        const signIn = done.some((agent) => agent.id !== 'claude-app') ? ' Sign in when it asks, so it can use your notes.' : '';
        setMessage(`Quit and reopen ${names}.${signIn}`);
      }
    } catch {
      setMessage(action === 'enable' ? 'Setup didn’t finish. Try again.' : 'Couldn’t remove it. Try again.');
      await configureAgents('status', []).then(setAgents).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  const turnOn = async () => {
    setBusy(true);
    setTurnOnError('');
    setMessage('');
    try {
      await setWorkspaceStdio(true);
      onAllowed(true);
    } catch {
      setTurnOnError('Couldn’t turn on workspace access. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const pending = (agents ?? []).filter((agent) => !agent.ready && !agent.problem);
  // Set up, yet nothing they ask for would get through.
  const blocked = !allowed && !pending.length && !!agents?.some((agent) => agent.ready);
  const about = agents?.length === 0
    ? 'No agents found on this Mac. Eavesy works with Claude, Codex, Gemini CLI, Cursor and OpenClaw.'
    : blocked
      ? 'Workspace access is off, so they can’t ask for a browser or your apps.'
      : pending.length
        ? 'They get a browser, your apps and your notes. Quit an agent before you set it up.'
        : 'They get a browser, your apps and your notes, and ask you first.';
  return (
    <>
      <Row
        label="Use Eavesy in your agents"
        hint={<span role="status">{(blocked ? turnOnError : message) || about}</span>}
      >
        {pending.length > 1 && (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void run('enable', pending.map((agent) => agent.id))}>Set up all</Button>
        )}
        {blocked && <Button variant="primary" size="sm" disabled={busy} onClick={() => void turnOn()}>Turn on</Button>}
      </Row>
      {agents?.map((agent) => {
        const { hint, action, label } = agentState(agent, allowed);
        return (
          <Row key={agent.id} label={agentNames[agent.id]} hint={hint}>
            {action && (
              <Button variant={action === 'remove' ? 'ghost' : pending.length > 1 ? 'outline' : 'primary'} size="sm" disabled={busy}
                aria-label={`${label} ${agentNames[agent.id]}`} onClick={() => void run(action, [agent.id])}>
                {label}
              </Button>
            )}
          </Row>
        );
      })}
    </>
  );
}

/** Copies a setup for an agent Eavesy can't set up itself. */
function ManualSetup({ command }: { command: string }) {
  const [client, setClient] = useState<WorkspaceClient>('claude');
  const [copied, setCopied] = useState<WorkspaceClient | null>(null);
  const [error, setError] = useState('');
  const copy = async () => {
    setError('');
    let config: string;
    try {
      config = workspaceConfig(command, client);
    } catch {
      setError('Reopen Eavesy from Applications to refresh its location.');
      return;
    }
    try {
      await copyText(config);
      setCopied(client);
      window.setTimeout(() => setCopied(null), 1800);
    } catch {
      setError('Couldn’t copy the setup. Try copying again.');
    }
  };
  return (
    <>
      <Row label="Set up by hand" hint={workspaceDestinations[client]}>
        <div className="flex items-center gap-2">
          <Select label="Agent" value={client} onChange={setClient}
            options={[{ value: 'claude', label: 'Claude' }, { value: 'codex', label: 'Codex' }, { value: 'gemini', label: 'Gemini CLI' }, { value: 'cursor', label: 'Cursor' }, { value: 'openclaw', label: 'OpenClaw' }]} />
          <Button variant="outline" size="sm" onClick={() => void copy()}>{copied === client ? 'Copied' : 'Copy setup'}</Button>
        </div>
      </Row>
      {error && <p role="alert" className="ev-set-hint">{error}</p>}
    </>
  );
}

function WorkspaceAccess({ enabled, onChange }: { enabled: boolean; onChange: (enabled: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const change = async (next: boolean) => {
    setBusy(true);
    setError('');
    try {
      await setWorkspaceStdio(next);
      onChange(next);
    } catch {
      setError('Couldn’t save workspace access. Try the switch again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Switch label="Workspace access" checked={enabled} disabled={busy} onCheckedChange={(next) => void change(next)}
        hint="Lets agents on this Mac ask for a browser, a virtual Mac or one of your apps." />
      {error && <p role="alert" className="ev-set-hint">{error}</p>}
    </>
  );
}

function LocalMcpCard({ active }: { active: boolean }) {
  const [info, setInfo] = useState<LocalMcpInfo | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [copied, setCopied] = useState<'url' | 'json' | null>(null);

  const refresh = useCallback(() => {
    setLoaded(false);
    void getLocalMcpInfo().then((next) => {
      setInfo(next);
      setLoaded(true);
    });
  }, []);

  useEffect(() => {
    if (!active) return;
    let live = true;
    void getLocalMcpInfo().then((next) => {
      if (!live) return;
      setInfo(next);
      setLoaded(true);
    });
    return () => { live = false; };
  }, [active]);

  const copy = (kind: 'url' | 'json') => {
    if (!info) return;
    const text = kind === 'url'
      ? info.url
      : JSON.stringify({
          mcpServers: {
            'eavesy-local': {
              url: `http://${info.address}/mcp`,
              headers: {
                Authorization: `Bearer ${info.token}`,
              },
            },
          },
        }, null, 2);
    void copyText(text).then(() => {
      setCopied(kind);
      window.setTimeout(() => setCopied((cur) => (cur === kind ? null : cur)), 1600);
    }).catch(() => {});
  };

  const failed = loaded && (!info || !info.running);

  const setAllowed = (workspaceEnabled: boolean) => setInfo((prev) => prev && { ...prev, workspaceEnabled });
  const allowed = !!info?.workspaceEnabled;
  return (
    <Section title="Agents on this Mac">
      {info?.workspaceCommand && (
        <>
          <AgentSetup active={active} allowed={allowed} onAllowed={setAllowed} />
          <Row label="Memory" hint="Choose when each agent looks things up or saves a note.">
            <Button variant="outline" size="sm" onClick={() => void openWebApp('/integrations')}>Manage</Button>
          </Row>
        </>
      )}
      <details className="ev-conn-about">
        <summary>Advanced</summary>
        <div className="ev-set-body">
          {info?.workspaceCommand && (
            <>
              <WorkspaceAccess enabled={allowed} onChange={setAllowed} />
              {allowed && <ManualSetup command={info.workspaceCommand} />}
            </>
          )}
          <Row
            label="Local MCP server"
            hint={failed ? 'Not running.' : info?.running ? `On ${info.address}. It can also search your files and open apps, so keep its private token to yourself.` : 'Starting.'}
          >
            <div className="flex items-center gap-2">
              {failed ? (
                <Button variant="outline" size="sm" onClick={refresh}>Retry</Button>
              ) : (
                <>
                  <Button variant="outline" size="sm" disabled={!info} onClick={() => copy('url')}>
                    {copied === 'url' ? 'Copied' : 'Copy URL'}
                  </Button>
                  <Button variant="outline" size="sm" disabled={!info} onClick={() => copy('json')}>
                    {copied === 'json' ? 'Copied' : 'Copy setup'}
                  </Button>
                </>
              )}
            </div>
          </Row>
        </div>
      </details>
    </Section>
  );
}
