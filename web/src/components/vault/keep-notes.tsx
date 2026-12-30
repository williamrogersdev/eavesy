import { useCallback, useEffect, useState } from 'react';
import { appButton } from '@/components/ui/app-page';
import { type McpToken, parseMcpTokens } from '@/lib/mcp-tokens';

/** The agents that may write but wait to be asked, each with one button to let it keep notes by itself. */
export function KeepNotes() {
  const [waiting, setWaiting] = useState<McpToken[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const load = useCallback(async () => {
    const response = await fetch('/api/mcp-tokens', { cache: 'no-store' }).catch(() => null);
    if (!response?.ok) return;
    setWaiting(parseMcpTokens(await response.json()).filter((one) => one.canWrite && !one.workspaceOnly && one.mode === 'recall' && (one.expiresAt === null || one.expiresAt > Date.now())));
  }, []);
  useEffect(() => { void load(); }, [load]);
  const allow = async (one: McpToken) => {
    setBusy(true);
    const response = await fetch('/api/mcp-tokens', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: one.id, mode: 'remember' }) }).catch(() => null);
    setMessage(response?.ok ? `${one.name} keeps notes by itself from its next session on.` : 'That could not be saved. Try again.');
    await load();
    setBusy(false);
  };
  if (!waiting.length && !message) return null;
  return (
    <section aria-label="Agents that wait to be asked" className="flex flex-col gap-2 rounded-[var(--ev-r-panel)] bg-ev-well p-4 text-sm">
      {waiting.length ? (
        <>
          <p className="text-ev-ink"><strong className="font-semibold">These agents take notes only when you ask.</strong> Let them write down what they learn and do as they work. You can change it back in Integrations.</p>
          <ul className="flex flex-col gap-1.5">
            {waiting.map((one) => (
              <li key={one.id} className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate text-ev-ink">{one.name} <span className="text-xs text-ev-ink-2">added {new Date(one.createdAt).toLocaleDateString()}</span></span>
                <button type="button" disabled={busy} className={appButton('secondary', 'sm')} onClick={() => void allow(one)}>Let it keep notes</button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {message ? <p role="status" className="text-ev-ink-2">{message}</p> : null}
    </section>
  );
}
