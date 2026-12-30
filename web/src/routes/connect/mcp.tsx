import { createFileRoute } from '@tanstack/react-router';
import { ArrowLeftRight, Check, Loader2, ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { BrandMark } from '@/components/brand-mark';
import { fetchWithSessionRefresh } from '@/lib/auth-fetch';
import { requireConnectAuth, signInRedirectHref } from '@/lib/connect-auth';
import { isRecord, optionalString } from '@/lib/json';
import { useSignOut } from '@/lib/use-sign-out';

const PARAM_KEYS = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'scope', 'state'] as const;
type Params = Partial<Record<(typeof PARAM_KEYS)[number], string>>;

export const Route = createFileRoute('/connect/mcp')({
  validateSearch: (search: Record<string, unknown>): Params =>
    Object.fromEntries(
      PARAM_KEYS.flatMap((key) => (typeof search[key] === 'string' ? [[key, search[key]]] : [])),
    ),
  beforeLoad: async ({ search }) => {
    const query = new URLSearchParams(search).toString();
    const returnTo = query ? `/connect/mcp?${query}` : '/connect/mcp';
    return requireConnectAuth(returnTo, 'eavesy:connect-mcp-reload');
  },
  head: () => ({
    meta: [
      { title: 'Connect an AI assistant to Eavesy' },
      { name: 'robots', content: 'noindex, nofollow' },
    ],
  }),
  component: ConnectMcpPage,
});

interface ConsentRequest {
  clientName: string;
  /** The site that published the app's own details, when it did. */
  clientHost?: string;
  returnsTo: { kind: 'web' | 'local' | 'app'; label: string };
  canWrite: boolean;
  canRead: boolean;
  canWorkspace: boolean;
  canMac: boolean;
}

function returnsToText(returnsTo: ConsentRequest['returnsTo']): string {
  if (returnsTo.kind === 'local') return 'the app on this computer';
  if (returnsTo.kind === 'app') return `the ${returnsTo.label} app`;
  return returnsTo.label;
}

function Permission({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <Check className="mt-0.5 h-4 w-4 shrink-0 text-ev-leaf" strokeWidth={2.5} aria-hidden />
      <span>
        <span className="block text-sm font-medium text-ev-ink">{title}</span>
        <span className="mt-0.5 block text-[13px] leading-snug text-ev-ink-2">{children}</span>
      </span>
    </li>
  );
}

/** The app that is asking, as a tile with its first letter: we have no logo we could trust. */
function AppTile({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="grid h-14 w-14 place-items-center rounded-2xl border border-ev-line bg-ev-raised font-round text-2xl font-extrabold text-ev-ink shadow-[var(--ev-e-1)]"
    >
      {(Array.from(name.trim())[0] ?? '?').toUpperCase()}
    </span>
  );
}

const PRIMARY_BUTTON =
  'inline-flex h-11 items-center justify-center gap-2 rounded-[var(--ev-r-pop)] bg-ev-coat px-4 text-sm font-semibold text-ev-paper hover:bg-ev-coat-hover disabled:opacity-60';
const SECONDARY_BUTTON =
  'inline-flex h-11 items-center justify-center rounded-[var(--ev-r-pop)] border border-ev-line-strong px-4 text-sm font-semibold text-ev-ink hover:bg-[var(--ev-hover)] disabled:opacity-60';

function ConnectMcpPage() {
  const params = Route.useSearch();
  const { authError } = Route.useRouteContext();
  const signOut = useSignOut();
  const [email, setEmail] = useState<string | null>(null);
  const [request, setRequest] = useState<ConsentRequest | null>(null);
  const [mode, setMode] = useState('recall');
  const [access, setAccess] = useState<'read' | 'write' | 'workspace'>('read');
  const [mac, setMac] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const query = new URLSearchParams(params).toString();
  const returnTo = query ? `/connect/mcp?${query}` : '/connect/mcp';
  const redirectToSignIn = useCallback(() => {
    window.location.assign(signInRedirectHref(returnTo));
  }, [returnTo]);

  useEffect(() => {
    if (authError) return;
    let cancelled = false;
    void fetchWithSessionRefresh('/api/me')
      .then(async (response): Promise<unknown> => (response.ok ? response.json() : null))
      .then((value) => {
        if (!cancelled && isRecord(value)) setEmail(optionalString(value.email) ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [authError]);

  useEffect(() => {
    if (authError) return;
    let cancelled = false;
    setRequest(null);
    setError(null);
    void fetchWithSessionRefresh(`/api/oauth/authorize?${query}`)
      .then(async (response): Promise<{ ok: boolean; status: number; value: unknown }> => ({
        ok: response.ok,
        status: response.status,
        value: await response.json().catch(() => null),
      }))
      .then(({ ok, status, value }) => {
        if (cancelled) return;
        if (status === 401) {
          redirectToSignIn();
          return;
        }
        if (!isRecord(value)) throw new Error('Something went wrong. Please try again.');
        if (!ok) throw new Error('Its request wasn’t one Eavesy can accept, so nothing was shared with it.');
        const returnsTo = isRecord(value.returnsTo) ? value.returnsTo : {};
        const kind = returnsTo.kind === 'local' || returnsTo.kind === 'app' ? returnsTo.kind : 'web';
        const scopes = Array.isArray(value.scopes) ? value.scopes : [];
        if (!scopes.includes('read') && !scopes.includes('workspace')) throw new Error('Unable to verify access.');
        setMode('recall');
        setMac(false);
        setAccess(scopes.includes('read') ? 'read' : 'workspace');
        setRequest({
          clientName: optionalString(value.clientName) ?? 'An app',
          clientHost: optionalString(value.clientHost),
          returnsTo: { kind, label: optionalString(returnsTo.label) ?? '' },
          canWrite: scopes.includes('write'),
          canRead: scopes.includes('read'),
          canWorkspace: scopes.includes('workspace') || scopes.includes('write'),
          canMac: scopes.includes('mac'),
        });
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : 'Something went wrong. Please try again.');
      });
    return () => {
      cancelled = true;
    };
  }, [authError, query, redirectToSignIn]);

  const granted = access === 'workspace' ? ['workspace'] : [...(access === 'write' ? ['read', 'write'] : ['read']), ...(mac ? ['mac'] : [])];

  const decide = async (decision: 'approve' | 'deny') => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetchWithSessionRefresh('/api/oauth/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ params, decision, agentMode: mode, scopes: granted }),
      });
      if (response.status === 401) {
        redirectToSignIn();
        return;
      }
      const value: unknown = await response.json().catch(() => null);
      const redirectTo = isRecord(value) ? optionalString(value.redirectTo) : undefined;
      if (!redirectTo) {
        throw new Error(response.status === 400 ? 'This request is no longer valid. Go back to the app and start connecting again.' : 'Something went wrong. Please try again.');
      }
      window.location.assign(redirectTo);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  };

  const switchAccount = () => {
    void signOut({ redirectUrl: signInRedirectHref(returnTo) });
  };

  const heading = authError
    ? 'Couldn’t check your sign-in'
    : request
      ? null
      : error
        ? 'This app can’t connect'
        : 'Connecting to Eavesy';

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-ev-well px-4 py-10">
      <div className="w-full max-w-[440px]">
        <div className="rounded-[20px] border border-ev-line bg-ev-paper px-6 py-8 shadow-[var(--ev-e-2)] sm:px-9 sm:py-10">
          <div className="flex items-center justify-center gap-3">
            {request ? (
              <>
                <AppTile name={request.clientName} />
                <ArrowLeftRight className="h-4 w-4 text-ev-ink-3" aria-hidden />
              </>
            ) : null}
            <span className="grid h-14 w-14 place-items-center rounded-2xl border border-ev-line bg-ev-raised shadow-[var(--ev-e-1)]">
              <BrandMark size={34} />
            </span>
          </div>

          <h1 className="mt-6 text-balance text-center text-[22px] font-semibold leading-tight tracking-tight text-ev-ink">
            {request ? (
              <>
                {request.clientName} wants to access your Eavesy account
              </>
            ) : (
              heading
            )}
          </h1>

          {authError ? (
            <>
              <p role="alert" className="mt-3 text-center text-sm text-ev-warn-ink">{authError}</p>
              <button type="button" onClick={() => window.location.reload()} className={`${PRIMARY_BUTTON} mt-6 w-full`}>
                Reload page
              </button>
            </>
          ) : (
            <>
              {email ? (
                <p className="mx-auto mt-3 flex w-fit max-w-full items-center gap-2 rounded-full border border-ev-line px-3 py-1 text-[13px] text-ev-ink-2">
                  <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-ev-coat-soft text-[11px] font-bold uppercase text-ev-ink">
                    {email[0]}
                  </span>
                  <span className="truncate">{email}</span>
                </p>
              ) : null}

              {request ? (
                <>
                  {request.canWorkspace && request.canRead ? (
                    <label className="mt-6 grid gap-2 text-sm font-medium">
                      Access for {request.clientName}
                      <select className="w-full rounded-lg border border-ev-line bg-ev-raised p-3 text-sm"
                        value={access} disabled={busy} onChange={event => { setAccess(event.target.value as typeof access); if (mode === 'remember') setMode('recall'); }}>
                        <option value="read">Read library</option>
                        <option value="workspace">Cloud workspace only</option>
                        {request.canWrite && <option value="write">Read and change library plus cloud workspace</option>}
                      </select>
                    </label>
                  ) : <p className="mt-6 text-sm font-medium">{access === 'workspace' ? 'Cloud workspace only' : 'Read library'}</p>}
                  {access !== 'workspace' && <label className="mt-3 grid gap-1 text-sm font-medium">
                    When to use Eavesy
                    <select className="w-full rounded-lg border border-ev-line bg-ev-raised p-3 text-sm"
                      value={mode} disabled={busy} onChange={event=>setMode(event.target.value)}>
                      <option value="manual">Only when asked</option>
                      <option value="recall">Recall relevant context automatically</option>
                      {access === 'write' && <option value="remember">Recall and remember automatically</option>}
                    </select>
                    {mode === 'remember' && <span className="text-xs font-normal">Keep notes and a log in your vault as it works, and save decisions, preferences and handoffs, without asking each time. Other agents with library access can read them.</span>}
                  </label>}
                  {request.canMac && access !== 'workspace' && <label className="mt-3 flex items-start gap-3 text-sm font-medium">
                    <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0" checked={mac} disabled={busy} onChange={event => setMac(event.target.checked)} />
                    <span>
                      Let it reach your Mac
                      <span className="mt-0.5 block text-[13px] font-normal leading-snug text-ev-ink-2">Only while cloud access is on in Eavesy on that Mac.</span>
                    </span>
                  </label>}
                  <ul className="mt-2 divide-y divide-ev-line rounded-[var(--ev-r-pop)] border border-ev-line bg-ev-raised">
                    {access === 'workspace' ? (
                      <Permission title="Your library stays private">
                        No access to recordings, notes, saved prompts or device messages.
                      </Permission>
                    ) : <>
                      <Permission title="Read your library and message you">
                        Search recordings, dictations, notes, captures, prompts, projects and tasks. Messages require permission on your Mac.
                      </Permission>
                      {access === 'write' && <Permission title="Make changes">
                        Save notes, update tasks, rename and file recordings, and send text to your devices.
                      </Permission>}
                      {mac && <Permission title="Ask to use apps on your Mac">
                        You say yes on the Mac for each task, and again before anything is sent, saved or deleted. What it sees in an app passes through Eavesy.
                      </Permission>}
                    </>}
                    {access !== 'read' && <>
                      <Permission title="Propose browser jobs and documents">
                        You review each job before it runs. Only you can control the desktop or download documents.
                      </Permission>
                      <Permission title="Follow its own jobs">
                        Read approved browser results and your review notes, stop browser jobs and check document progress.
                      </Permission>
                    </>}
                    <Permission title="Search public freight records">
                      Send a US city, state and cargo filter to the federal registry.
                    </Permission>
                  </ul>
                </>
              ) : !error ? (
                <p className="mt-4 flex items-center justify-center gap-2 text-sm text-ev-ink-2">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Checking the request
                </p>
              ) : null}

              {error ? <p role="alert" className={`mt-4 text-sm text-ev-warn-ink ${request ? '' : 'text-center'}`}>{error}</p> : null}
              {error && !request ? (
                <p className="mt-2 text-center text-sm text-ev-ink-2">Go back to the app and start connecting again.</p>
              ) : null}

              {request ? (
                <>
                  <div className="mt-6 grid grid-cols-2 gap-3">
                    <button type="button" onClick={() => void decide('deny')} disabled={busy} className={SECONDARY_BUTTON}>
                      Cancel
                    </button>
                    <button type="button" onClick={() => void decide('approve')} disabled={busy} className={PRIMARY_BUTTON}>
                      {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
                      Allow access
                    </button>
                  </div>
                  <p className="mt-4 text-center text-xs leading-relaxed text-ev-ink-2">
                    You will be sent back to <span className="font-medium text-ev-ink">{returnsToText(request.returnsTo)}</span>.
                    {request.clientHost ? (
                      <>
                        {' '}
                        This app’s details are published at <span className="font-medium text-ev-ink">{request.clientHost}</span>.
                      </>
                    ) : null}
                  </p>
                </>
              ) : null}
            </>
          )}
        </div>

        <div className="mt-5 space-y-2 px-2 text-center text-xs text-ev-ink-2">
          {request ? (
            <p className="flex items-center justify-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>
                Remove access at any time in{' '}
                <a href="/app/integrations" className="underline underline-offset-2 hover:text-ev-ink">Integrations</a>.
              </span>
            </p>
          ) : null}
          <p>
            {authError ? null : (
              <>
                <button type="button" onClick={switchAccount} className="underline underline-offset-2 hover:text-ev-ink">
                  Use a different account
                </button>
                <span aria-hidden> · </span>
              </>
            )}
            <a href="/privacy" className="hover:text-ev-ink">Privacy</a>
            <span aria-hidden> · </span>
            <a href="/terms" className="hover:text-ev-ink">Terms</a>
          </p>
        </div>
      </div>
    </main>
  );
}
