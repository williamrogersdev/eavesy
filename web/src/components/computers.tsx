import { Check, Copy } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { appButton } from '@/components/ui/app-page';
import { CONNECT_COMMAND } from '@/lib/computers';
import type { Computer } from '@/server/computers';

const REFRESH_MS = 10_000;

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
      <p className="text-ev-ink-2">Run this in a terminal on the Mac or Linux computer, then press Allow.</p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 max-w-full break-all rounded-[var(--ev-r-ctl)] bg-ev-well px-3 py-2 font-mono text-[13px]">{CONNECT_COMMAND}</code>
        <button type="button" onClick={() => void copy()} className={appButton('secondary', 'sm')}>
          {state === 'copied' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          <span aria-live="polite">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Select it to copy' : 'Copy'}</span>
        </button>
      </div>
    </div>
  );
}

/** The user's computers, and whether the agents on each can reach Eavesy. */
export function useComputers() {
  const [computers, setComputers] = useState<Computer[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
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

  async function disconnect(computer: Computer) {
    if (!computer.id || !confirm(`Disconnect ${computer.name}? Its agents can no longer reach Eavesy until you connect it again.`)) return;
    const response = await fetch('/api/computers', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: computer.id }) }).catch(() => null);
    setError(response?.ok ? '' : `Could not disconnect ${computer.name}. Try again.`);
    await refresh();
  }
  return { computers, failed, error, disconnect };
}
