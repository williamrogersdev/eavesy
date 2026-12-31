import { useCallback, useEffect, useState } from 'react';
import { Link } from '@/components/ui/app-link';
import { appButton } from '@/components/ui/app-page';
import { type McpToken, parseMcpTokens } from '@/lib/mcp-tokens';

const ANSWERED = 'eavesy:keep-notes-answered';
const answered = () => {
  try {
    return new Set(JSON.parse(localStorage.getItem(ANSWERED) ?? '[]') as string[]);
  } catch {
    return new Set<string>();
  }
};

/**
 * The agents that may write but wait to be asked, each with one button to let it keep notes by itself, and how many
 * can only read. With `once` it asks about each connection a single time in this browser, for pages people come to anyway.
 */
export function KeepNotes({ once }: { once?: boolean }) {
  const [waiting, setWaiting] = useState<McpToken[]>([]);
  const [readers, setReaders] = useState<McpToken[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const load = useCallback(async () => {
    const response = await fetch('/api/mcp-tokens', { cache: 'no-store' }).catch(() => null);
    if (!response?.ok) return;
    const before = once ? answered() : new Set<string>();
    const asking = parseMcpTokens(await response.json().catch(() => null)).filter((one) => !one.workspaceOnly && one.mode === 'recall' && (one.expiresAt === null || one.expiresAt > Date.now()) && !before.has(one.id));
    setWaiting(asking.filter((one) => one.canWrite));
    setReaders(asking.filter((one) => !one.canWrite));
  }, [once]);
  useEffect(() => { void load(); }, [load]);

  const allow = async (one: McpToken) => {
    setBusy(true);
    const response = await fetch('/api/mcp-tokens', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: one.id, mode: 'remember' }) }).catch(() => null);
    setMessage(response?.ok ? `${one.name} keeps notes by itself from its next session on.` : 'That could not be saved. Try again.');
    await load();
    setBusy(false);
  };
  const dismiss = () => {
    try {
      localStorage.setItem(ANSWERED, JSON.stringify([...answered(), ...[...waiting, ...readers].map((one) => one.id)].slice(-200)));
    } catch {
      // Without storage it asks again next time.
    }
    setWaiting([]);
    setReaders([]);
    setMessage('');
  };

  if (!waiting.length && !readers.length && !message) return null;
  return (
    <section aria-label="Agents that wait to be asked" className="flex flex-col gap-2 rounded-[var(--ev-r-panel)] bg-ev-well p-4 text-sm">
      {waiting.length ? (
        <>
          <p className="text-ev-ink"><strong className="font-semibold">Let your agents take notes?</strong> These write only when you ask. They can keep notes and a log in your vault as they work, and update the notes your other agents keep, so the next agent knows what happened.</p>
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
      {readers.length ? (
        <p className="break-words text-ev-ink-2">
          {readers.map((one) => one.name).join(', ')} can only read. To let {readers.length === 1 ? 'it' : 'them'} take notes, sign in to Eavesy again from {readers.length === 1 ? 'that app' : 'those apps'} and pick “Read, and take notes as it works”.{' '}
          <Link href="/app/integrations" className="font-semibold text-ev-coat hover:text-ev-coat-hover">See connections</Link>
        </p>
      ) : null}
      {message ? <p role="status" className="text-ev-ink-2">{message}</p> : null}
      {once ? <button type="button" className={`${appButton('ghost', 'sm')} self-start`} onClick={dismiss}>{waiting.length ? 'Not now' : 'Got it'}</button> : null}
    </section>
  );
}
