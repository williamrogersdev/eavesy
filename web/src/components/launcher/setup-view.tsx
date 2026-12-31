'use client';

import { AudioLines, Bot, Check, Mic, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Kbd, Mascot, type MascotState } from '@/components/launcher/ui';
import { ackDictationText, configureAgents, getLocalMcpInfo, onDictationText, setDictationInPanel, type AccountInfo, type AgentDefault, type Permissions, type PrivacyPane } from '@/lib/desktop/bridge';
import { AgentSetup, agentsToSetUp } from './agent-setup';
import { isGranted, PermissionChecklist, setupPermissionsReady, usesFnKey, useOnGrant } from './permission-checklist';
import { ShortcutRow, useShortcuts } from './shortcut-row';
import type { SetupPermissionKind } from './use-setup-permissions';
import { useLiveLines } from './use-live-lines';

/**
 * Sign in first: an account is what makes Eavesy useful (sync, summaries, agents), so it is the
 * main way in, with a quiet link under it for staying on this Mac. Then access, then the AI agents
 * already on this Mac (skipped when there are none), then an optional try. Each step has one
 * primary button, always in the same place. The order is also the analytics order (`SETUP_STEPS` in
 * desktop/src-tauri/src/commands.rs).
 */
export const STEPS = ['Sign in', 'Permissions', 'Agents', 'Try it'] as const;
const SIGN_IN = 0;
const PERMISSIONS = 1;
const AGENTS = 2;
const TRY_IT = 3;
/** Where setup picks up when Eavesy reopens partway through, past the sign-in screen. */
export const AFTER_SIGN_IN = PERMISSIONS;

const WITHOUT_ACCOUNT = 'eavesy.setup.without-account';
/**
 * Chose to go on without an account. Kept until setup is finished, started again or taken back to
 * the sign-in screen, even across a quit: a permission can make Eavesy reopen partway through.
 */
export function wentWithoutAccount(): boolean {
  try {
    return window.localStorage.getItem(WITHOUT_ACCOUNT) === 'true';
  } catch {
    return false;
  }
}
export function setWentWithoutAccount(on: boolean): void {
  try {
    if (on) window.localStorage.setItem(WITHOUT_ACCOUNT, 'true');
    else window.localStorage.removeItem(WITHOUT_ACCOUNT);
  } catch {
    // No storage: reopening partway through starts at the sign-in screen again.
  }
}

/** What Eavesy is for, on the first screen: nobody signs in to an app they can't picture. */
const PROMISES: { icon: LucideIcon; title: string; text: string }[] = [
  { icon: Mic, title: 'Talk instead of typing', text: 'Your words land where your cursor is, in any app.' },
  { icon: AudioLines, title: 'Keep up with meetings', text: 'Calls are recorded and written up, with what to do next.' },
  { icon: Bot, title: 'Stay on top of your AI agents', text: 'Claude, Codex and others ask you here instead of waiting unseen.' },
];

export function SetupView({
  step,
  onStep,
  paired,
  connecting,
  account,
  permissions,
  checking,
  listening,
  liveSessionId,
  dictationHotkey,
  toggleHotkey,
  onConnect,
  onCancelConnect,
  onRequest,
  onOpenPrivacy,
  onRelaunch,
  onShortcutsChanged,
  onFinish,
}: {
  /** Kept by the launcher so a detour to Settings comes back to the same step. */
  step: number;
  onStep: (step: number) => void;
  paired: boolean;
  connecting: boolean;
  account: AccountInfo | null | undefined;
  permissions: Permissions | null;
  checking: SetupPermissionKind | null;
  /** A dictation is recording right now (the mic is live). */
  listening: boolean;
  /** The recording running now, for its words as they are heard. */
  liveSessionId: string | null;
  dictationHotkey: string;
  toggleHotkey: string;
  onConnect: () => void;
  onCancelConnect: () => void;
  onRequest: (kind: SetupPermissionKind) => Promise<boolean>;
  onOpenPrivacy: (pane: PrivacyPane) => void;
  onRelaunch: () => void;
  /** A shortcut was changed on the Try it step. */
  onShortcutsChanged: () => void;
  onFinish: () => void;
}) {
  const setStep = onStep;
  // Read as setup opens. Until it's known that there are none (null), the step stays: it looks for
  // itself and says so when it can't.
  const [agents, setAgents] = useState<AgentDefault[] | null>(null);
  const [agentAccess, setAgentAccess] = useState(false);
  useEffect(() => {
    let live = true;
    void (async () => {
      const info = await getLocalMcpInfo();
      // Only the Mac app can give agents its tools.
      if (!info?.workspaceCommand) {
        if (live) setAgents([]);
        return;
      }
      setAgentAccess(info.workspaceEnabled === true);
      const found = await configureAgents('status', []);
      if (live) setAgents(found);
    })().catch(() => {});
    return () => { live = false; };
  }, []);
  const steps = STEPS.map((_, i) => i).filter((i) => i !== AGENTS || agents?.length !== 0 || step === AGENTS);
  const at = steps.indexOf(step);
  const onward = () => setStep(steps[at + 1] ?? step);
  // Reached before the look for agents ended, and there are none: nothing to do here.
  const noAgents = step === AGENTS && agents?.length === 0;
  useEffect(() => { if (noAgents) setStep(TRY_IT); }, [noAgents, setStep]);
  const [cheer, setCheer] = useState(false);
  const [tried, setTried] = useState('');
  // Only a paste proves dictation reached the cursor; typing in the box doesn't count.
  const [pasted, setPasted] = useState(false);
  const fnInUse = usesFnKey(dictationHotkey, toggleHotkey);
  const pasteOn = permissions?.accessibility === true;
  const talk = dictationHotkey;
  const shortcuts = useShortcuts(onShortcutsChanged);
  const tryBox = useRef<HTMLTextAreaElement>(null);
  const ready = setupPermissionsReady(permissions, paired);
  const hearing = useLiveLines(step === TRY_IT && listening ? liveSessionId : null, 2).map((line) => line.text).join(' ');

  // Signing in finishes in the browser: when the sign-in started here lands, move on by itself.
  const waitedForBrowser = useRef(false);
  useEffect(() => {
    if (connecting) waitedForBrowser.current = true;
    if (!paired || !waitedForBrowser.current) return;
    waitedForBrowser.current = false;
    if (step === SIGN_IN) setStep(PERMISSIONS);
  }, [connecting, paired, step, setStep]);

  // Dictating into this panel can't go through ⌘V: Eavesy hands the words over itself.
  useEffect(() => {
    if (step !== TRY_IT) return;
    let disposed = false;
    let off: (() => void) | undefined;
    void setDictationInPanel(true).catch(() => {});
    void onDictationText((text, sessionId) => {
      const box = tryBox.current;
      const caret = box ? { start: box.selectionStart, end: box.selectionEnd } : null;
      setTried((current) => {
        const start = caret?.start ?? current.length;
        const end = caret?.end ?? current.length;
        const before = current.slice(0, start);
        const joined = before && !/\s$/.test(before) ? `${before} ${text}` : `${before}${text}`;
        return joined + current.slice(end);
      });
      setPasted(true);
      tryBox.current?.focus();
      void ackDictationText(sessionId).catch(() => {});
    }).then((unlisten) => { if (disposed) unlisten(); else off = unlisten; });
    return () => {
      disposed = true;
      off?.();
      void setDictationInPanel(false).catch(() => {});
    };
  }, [step]);

  // One small lift each time macOS turns something on.
  useOnGrant(permissions, () => setCheer(true));
  useEffect(() => {
    if (!cheer) return;
    const id = window.setTimeout(() => setCheer(false), 1200);
    return () => window.clearTimeout(id);
  }, [cheer]);

  // The fn key works only once Eavesy has reopened, if it was allowed on this screen.
  const fnOn = isGranted(permissions, 'inputMonitoring');
  const [fnOnAtStart, setFnOnAtStart] = useState(fnOn);
  if (fnOnAtStart === undefined && fnOn !== undefined) setFnOnAtStart(fnOn);
  const mustReopen = fnInUse && fnOnAtStart === false && permissions?.inputMonitoring === true;

  const agentsReady = agentAccess && !!agents?.length && agents.every((agent) => agent.ready && !agent.problem);
  // Nothing on the Agents step is left to press, whatever still needs you elsewhere.
  const agentsDone = !!agents && !agentsToSetUp(agents).length && (agentAccess || !agents.some((agent) => agent.ready));
  const heard = pasted && tried.trim().length > 0;
  const mascot: MascotState = listening
    ? 'listening'
    : cheer || heard || (step === SIGN_IN && paired) || (step === AGENTS && agentsReady)
      ? 'happy'
      : connecting
        ? 'thinking'
        : 'idle';

  const goBack = () => {
    const to = steps[at - 1] ?? step;
    // On the sign-in screen, the choice is open again.
    if (to === SIGN_IN) setWentWithoutAccount(false);
    setStep(to);
  };
  const back = step > 0 ? <Button variant="ghost" size="md" onClick={goBack}>Back</Button> : <span />;
  const next = (disabled = false, title?: string) => (
    <Button variant="primary" size="md" disabled={disabled} title={title} onClick={onward}>Continue</Button>
  );

  let body: ReactNode;
  let footer: ReactNode;
  if (step === SIGN_IN) {
    body = paired ? (
      <>
        <h2 className="ev-onb-title">You’re signed in</h2>
        <p className="ev-onb-lead">{account?.email ?? account?.name ?? 'This Mac is connected to your account.'}</p>
      </>
    ) : connecting ? (
      <>
        <h2 className="ev-onb-title">Approve this Mac in your browser</h2>
        <p className="ev-onb-lead">Click <b>Approve this Mac</b> on the page that opened. This screen moves on by itself.</p>
      </>
    ) : (
      <>
        <h2 className="ev-onb-title">Hi, I’m Eavesy</h2>
        <p className="ev-onb-lead">I listen when you ask me to, and take care of the typing. Setup takes about two minutes.</p>
        <ul className="ev-onb-promises">
          {PROMISES.map(({ icon: Icon, title, text }) => (
            <li key={title}>
              <span className="ev-onb-promise-icon" aria-hidden><Icon size={17} strokeWidth={1.75} /></span>
              <span><b>{title}</b>{text}</span>
            </li>
          ))}
        </ul>
        <p className="ev-onb-note">Sign in or create an account on the same page. It keeps your recordings and notes in one place.</p>
      </>
    );
    footer = paired ? (
      <><span />{next()}</>
    ) : connecting ? (
      <>
        <Button variant="ghost" size="md" onClick={onCancelConnect}>Cancel</Button>
        <Button variant="primary" size="md" loading disabled>Waiting for you in the browser…</Button>
      </>
    ) : (
      <div className="ev-onb-ways">
        <Button variant="primary" size="md" onClick={onConnect}>Sign in at eavesy.com</Button>
        <button type="button" className="ev-link" onClick={() => { setWentWithoutAccount(true); onward(); }}>Use without an account</button>
      </div>
    );
  } else if (step === PERMISSIONS) {
    const kinds: SetupPermissionKind[] = ['mic', 'accessibility'];
    if (fnInUse) kinds.push('inputMonitoring');
    if (!paired) kinds.splice(1, 0, 'speech');
    const done = kinds.every((kind) => isGranted(permissions, kind));
    body = (
      <>
        <h2 className="ev-onb-title">{!done ? 'Let Eavesy help' : mustReopen ? 'One last thing' : 'All set'}</h2>
        <p className="ev-onb-lead">
          {done
            ? mustReopen
              ? 'Reopen Eavesy so the fn key works. Setup carries on from here.'
              : 'Eavesy asks for anything else the first time you use it.'
            : 'Your Mac asks you to allow each of these. You can turn them off again at any time.'}
        </p>
        <div className="ev-card">
          <PermissionChecklist
            permissions={permissions}
            checking={checking}
            fnInUse={fnInUse}
            speechRequired={!paired}
            setup
            only={kinds}
            onRequest={onRequest}
            onOpenSettings={onOpenPrivacy}
            onRelaunch={onRelaunch}
          />
        </div>
      </>
    );
    const why = ready ? undefined : permissions?.mic === true ? 'Allow Speech Recognition first' : 'Allow the microphone first';
    footer = (
      <>
        {back}
        {ready && !done
          ? <Button variant="outline" size="md" title="You can allow the rest later, in Settings" onClick={onward}>Skip the rest</Button>
          : mustReopen
            ? <Button variant="outline" size="md" title="The fn key won’t work until Eavesy reopens" onClick={onward}>Continue</Button>
            : next(!ready, why)}
      </>
    );
  } else if (step === AGENTS) {
    body = (
      <>
        <h2 className="ev-onb-title">{agentsReady ? 'Your agents are connected' : 'Connect your agents'}</h2>
        <p className="ev-onb-lead">They’re already on your Mac. Eavesy lets them do more for you, and they ask before they use one of your apps.</p>
        <div className="ev-card">
          <AgentSetup active allowed={agentAccess} onAllowed={setAgentAccess} onAgents={setAgents} />
        </div>
        <p className="ev-onb-note">You can change this at any time in Settings, under Connections.</p>
      </>
    );
    footer = (
      <>
        {back}
        {agentsDone ? next() : <Button variant="outline" size="md" onClick={onward}>Not now</Button>}
      </>
    );
  } else {
    body = (
      <>
        <h2 className="ev-onb-title">You’re ready</h2>
        <p className="ev-onb-lead">
          {!talk
            ? 'Give Talk a shortcut below to dictate into any app.'
            : usesFnKey(talk)
              ? <>Tap <Kbd keys="fn" />, talk, then tap <Kbd keys="fn" /> again. Your words appear where your cursor is.</>
              : <>Hold <Kbd keys={talk} /> and talk, then let go. Your words appear where your cursor is.</>}
        </p>
        <textarea
          ref={tryBox}
          autoFocus
          data-listening={listening || undefined}
          className="ev-onb-try"
          value={tried}
          onChange={(event) => {
            setTried(event.target.value);
            const inputType = (event.nativeEvent as InputEvent).inputType;
            if (inputType === 'insertFromPaste') setPasted(true);
            else if (!event.target.value.trim()) setPasted(false);
          }}
          placeholder={listening ? 'Listening…' : 'Try it here. Say: “Lunch on Friday works for me.”'}
          rows={3}
          aria-label="Try dictation here"
        />
        <p className="ev-onb-note" role="status">
          {heard ? (
            <span className="ev-onb-ok"><Check size={14} strokeWidth={2.25} aria-hidden /> It works.</span>
          ) : listening ? (
            <span className="ev-onb-hearing"><span className="ev-onb-rec" aria-hidden />{hearing ? <bdi>{hearing}</bdi> : 'Listening…'}</span>
          ) : pasteOn ? null : (
            <>Eavesy can’t paste for you yet, so press <Kbd keys="⌘V" /> after you talk. <button type="button" className="ev-link" onClick={() => setStep(PERMISSIONS)}>Allow it</button></>
          )}
        </p>
        <div className="ev-card">
          <ShortcutRow shortcuts={shortcuts} action="dictation" hint="Change it if it clashes with another app." />
        </div>
      </>
    );
    footer = <>{back}<Button variant="primary" size="md" onClick={onFinish}>Start using Eavesy</Button></>;
  }

  return (
    <div className="ev-onb" data-step={step === SIGN_IN ? 'welcome' : undefined}>
      <div className="ev-onb-scroll">
        <div className="ev-onb-head">
          <Mascot state={mascot} size={step === SIGN_IN ? 88 : 44} recording={listening} />
          <div className="ev-steps" role="img" aria-label={`Step ${at + 1} of ${steps.length}: ${STEPS[step]}`}>
            {steps.map((i) => (
              <i key={STEPS[i]} data-state={i < step ? 'done' : i === step ? 'on' : undefined} />
            ))}
            <span>{STEPS[step]}</span>
          </div>
        </div>
        {body}
      </div>
      <div className="ev-onb-foot">{footer}</div>
    </div>
  );
}
