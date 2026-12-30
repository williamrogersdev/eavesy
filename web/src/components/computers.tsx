import { Check, Copy, Plus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AppAlert, appButton } from '@/components/ui/app-page';
import { CONNECT_COMMAND } from '@/lib/computers';
import { cn } from '@/lib/utils';
import type { Computer } from '@/server/computers';

const REFRESH_MS = 10_000;
const when = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** The one command, with a button that copies it. */
export function ConnectCommand() {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(CONNECT_COMMAND);
      setState('copied');
    } catch {
      setState('failed');
    }
    window.setTimeout(() => setState('idle'), 2_000);
  };
  return (
    <div className="grid gap-2 text-sm text-ev-ink">
      <p>On the Mac or Linux computer, paste this in its terminal, then press Allow on the page it opens.</p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 max-w-full break-all rounded-[var(--ev-r-ctl)] bg-ev-well px-3 py-2 font-mono text-[13px]">{CONNECT_COMMAND}</code>
        <button type="button" onClick={() => void copy()} className={appButton('secondary', 'sm')}>
          {state === 'copied' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          <span aria-live="polite">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Select it to copy' : 'Copy'}</span>
        </button>
      </div>
      <p className="text-[13px] text-ev-ink-2">It connects Claude Code, Codex, Gemini CLI and Cursor, whichever it finds. Run it yourself: Claude Code doesn’t let an agent add a connection.</p>
    </div>
  );
}

/** The user's computers, and whether the agents on each can reach Eavesy. */
export function Computers({ onLoaded }: { onLoaded?: (loaded: boolean) => void }) {
  const [computers, setComputers] = useState<Computer[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const response = await fetch('/api/computers', { cache: 'no-store' });
      if (!response.ok) throw new Error('failed');
      setComputers(await response.json<Computer[]>());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => document.visibilityState === 'visible' && void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);
  const loaded = computers !== null || failed;
  useEffect(() => {
    onLoaded?.(loaded);
    return () => onLoaded?.(false);
  }, [loaded, onLoaded]);

  async function disconnect(computer: Computer) {
    if (!computer.id || !confirm(`Disconnect ${computer.name}? Its agents can no longer reach Eavesy until you connect it again.`)) return;
    const response = await fetch('/api/computers', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: computer.id }) }).catch(() => null);
    setError(response?.ok ? '' : `Could not disconnect ${computer.name}. Try again.`);
    await refresh();
  }

  if (!computers) return failed ? <AppAlert>Could not load your computers. Trying again.</AppAlert> : null;
  const open = adding || !computers.some((one) => one.connected);
  return (
    <section className="grid gap-2">
      <div className="flex min-h-9 items-center justify-between gap-3">
        <h2 className="font-round text-[15px] font-bold text-ev-ink">Computers</h2>
        {open ? null : <button type="button" className={appButton('secondary', 'sm')} onClick={() => setAdding(true)}><Plus className="h-3.5 w-3.5" /> Connect a computer</button>}
      </div>
      {computers.length ? (
        <ul aria-label="Computers" className="divide-y divide-ev-line overflow-hidden rounded-[var(--ev-r-panel)] bg-ev-raised shadow-[0_0_0_0.5px_var(--ev-line-strong)]">
          {computers.map((computer) => <Row key={computer.id ?? computer.name} computer={computer} onDisconnect={() => void disconnect(computer)} />)}
        </ul>
      ) : null}
      {error ? <AppAlert>{error}</AppAlert> : null}
      {open ? (
        <div className="grid gap-3 rounded-[var(--ev-r-panel)] bg-ev-raised p-4 shadow-[0_0_0_0.5px_var(--ev-line-strong)]">
          <h3 className="font-round text-sm font-bold text-ev-ink">Connect a computer</h3>
          <ConnectCommand />
          {adding ? <button type="button" className={cn(appButton('ghost', 'sm'), 'justify-self-start')} onClick={() => setAdding(false)}>Close</button> : null}
        </div>
      ) : null}
    </section>
  );
}

function Row({ computer, onDisconnect }: { computer: Computer; onDisconnect: () => void }) {
  const agents = computer.agents.filter((one) => one.connected);
  const readOnly = agents.length > 0 && agents.every((one) => !one.can_write);
  const detail = computer.connected
    ? [agents.map((one) => one.agent).join(', '), readOnly ? 'only reads' : null, computer.last_used ? `last used ${when(computer.last_used)}` : 'not used yet']
    : [computer.agents.length ? null : 'Has the Eavesy app, but its agents aren’t connected', computer.last_used ? `last used ${when(computer.last_used)}` : null, computer.agents.length ? 'run the command there to connect it again' : null];
  return (
    <li className="flex flex-col items-start gap-1.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <span className="min-w-0 max-w-full">
        <span className="block truncate font-round text-[15px] font-bold text-ev-ink">{computer.name}</span>
        <span className="block break-words text-[13px] text-ev-ink-2">{detail.filter(Boolean).join(' · ')}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {computer.connected ? <button type="button" className={appButton('ghost', 'sm')} onClick={onDisconnect}>Disconnect</button> : null}
        <span className={cn('rounded-full px-2.5 py-0.5 text-xs font-bold', computer.connected ? 'bg-ev-leaf-soft text-ev-leaf' : 'bg-ev-warn-soft text-ev-warn-ink')}>{computer.connected ? 'Connected' : 'Not connected'}</span>
      </span>
    </li>
  );
}
