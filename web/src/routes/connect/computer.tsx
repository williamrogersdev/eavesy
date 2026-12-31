import { createFileRoute } from '@tanstack/react-router';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { BrandMark } from '@/components/brand-mark';
import { appInput } from '@/components/ui/app-page';
import { fetchWithSessionRefresh } from '@/lib/auth-fetch';
import type { ComputerAccess } from '@/lib/computers';
import { requireConnectAuth, signInRedirectHref } from '@/lib/connect-auth';
import { isRecord, optionalString } from '@/lib/json';
import { useSignOut } from '@/lib/use-sign-out';

const pathFor = (code: string) => (code ? `/connect/computer?code=${encodeURIComponent(code)}` : '/connect/computer');

export const Route = createFileRoute('/connect/computer')({
  validateSearch: (search: Record<string, unknown>) => ({ code: typeof search.code === 'string' ? search.code : '' }),
  beforeLoad: async ({ search }) => requireConnectAuth(pathFor(search.code), 'eavesy:connect-computer-reload'),
  head: () => ({
    meta: [{ title: 'Connect a computer to Eavesy' }, { name: 'robots', content: 'noindex, nofollow' }],
  }),
  component: ConnectComputerPage,
});

interface Request {
  name: string;
  apps: string[];
  status: string;
  requestedAt: number;
  sameNetwork: boolean | null;
}

const CHOICES: { access: ComputerAccess; label: string; about: string }[] = [
  { access: 'notes', label: 'Read, take notes and message my other agents', about: 'Keeps notes and a log in your vault without asking each time, so any agent can pick up from another.' },
  { access: 'write', label: 'Read, message, and make changes when I ask', about: 'Leaves no notes unless you ask for them.' },
  { access: 'read', label: 'Only read', about: 'Finds things in your library. It can’t message your other agents.' },
];
const EXPIRED = 'This link ran out or was already used. Run the command on that computer again for a new one.';
const FAILED = 'Something went wrong. Please try again.';
const PRIMARY = 'inline-flex h-11 items-center justify-center gap-2 rounded-[var(--ev-r-pop)] bg-ev-coat px-4 text-sm font-semibold text-ev-paper hover:bg-ev-coat-hover disabled:opacity-60';
const SECONDARY = 'inline-flex h-11 items-center justify-center rounded-[var(--ev-r-pop)] border border-ev-line-strong px-4 text-sm font-semibold text-ev-ink hover:bg-[var(--ev-hover)] disabled:opacity-60';

function parse(value: unknown): Request | null {
  if (!isRecord(value) || typeof value.name !== 'string' || !Array.isArray(value.apps) || typeof value.requestedAt !== 'number') return null;
  return {
    name: value.name,
    apps: value.apps.filter((app): app is string => typeof app === 'string'),
    status: typeof value.status === 'string' ? value.status : 'waiting',
    requestedAt: value.requestedAt,
    sameNetwork: typeof value.sameNetwork === 'boolean' ? value.sameNetwork : null,
  };
}

function ConnectComputerPage() {
  const { code } = Route.useSearch();
  const { authError } = Route.useRouteContext();
  const signOut = useSignOut();
  const [email, setEmail] = useState<string | null>(null);
  const [request, setRequest] = useState<Request | null>(null);
  const [name, setName] = useState('');
  const [access, setAccess] = useState<ComputerAccess>('notes');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(code ? null : 'This link is missing its code. Run the command on that computer again.');

  const load = useCallback(async (): Promise<Request | null> => {
    const response = await fetchWithSessionRefresh(`/api/computers/link?code=${encodeURIComponent(code)}`);
    if (response.status === 401) {
      window.location.assign(signInRedirectHref(pathFor(code)));
      return null;
    }
    if (!response.ok) throw new Error(response.status === 404 ? EXPIRED : FAILED);
    return parse(await response.json());
  }, [code]);

  useEffect(() => {
    if (authError || !code) return;
    let gone = false;
    void fetchWithSessionRefresh('/api/me')
      .then(async (response): Promise<unknown> => (response.ok ? response.json() : null))
      .then((value) => { if (!gone && isRecord(value)) setEmail(optionalString(value.email) ?? null); })
      .catch(() => {});
    void load()
      .then((next) => {
        if (gone || !next) return;
        setRequest(next);
        setName(next.name);
      })
      .catch((cause: unknown) => { if (!gone) setError(cause instanceof Error ? cause.message : FAILED); });
    return () => { gone = true; };
  }, [authError, code, load]);

  // Allowed, and not collected yet: the computer does its part within seconds.
  const waiting = request?.status === 'allowed';
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void load().then((next) => next && setRequest(next)).catch(() => setError('That computer did not finish. Run the command there again.')), 2_000);
    return () => clearInterval(timer);
  }, [waiting, load]);

  const answer = async (choice: ComputerAccess | 'deny') => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetchWithSessionRefresh('/api/computers/link', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, access: choice, name }),
      });
      if (!response.ok) throw new Error(response.status === 404 ? EXPIRED : FAILED);
      setRequest((current) => current && { ...current, name: name.trim() || current.name, status: choice === 'deny' ? 'denied' : 'allowed' });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : FAILED);
    } finally {
      setBusy(false);
    }
  };

  const status = request?.status;
  const heading = authError ? 'Couldn’t check your sign-in'
    : status === 'done' ? `${request?.name} is connected`
    : status === 'allowed' ? `Finishing on ${request?.name}`
    : status === 'denied' ? 'Not connected'
    : request ? 'Connect this computer to Eavesy?'
    : error ? 'This computer can’t connect' : 'Checking the request';

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-ev-well px-4 py-10">
      <div className="w-full max-w-[440px] rounded-[20px] border border-ev-line bg-ev-paper px-6 py-8 shadow-[var(--ev-e-2)] sm:px-9 sm:py-10">
        <BrandMark size={40} className="mx-auto" />
        <h1 className="mt-5 text-balance text-center text-[22px] font-semibold leading-tight tracking-tight text-ev-ink">{heading}</h1>
        {email && !authError ? <p className="mt-2 truncate text-center text-[13px] text-ev-ink-2">Signed in as {email}</p> : null}

        {authError ? (
          <>
            <p role="alert" className="mt-3 text-center text-sm text-ev-warn-ink">{authError}</p>
            <button type="button" onClick={() => window.location.reload()} className={`${PRIMARY} mt-6 w-full`}>Reload page</button>
          </>
        ) : status === 'done' ? (
          <div className="mt-5 grid gap-4 text-center text-sm text-ev-ink">
            <CheckCircle2 className="mx-auto h-8 w-8 text-ev-leaf" aria-hidden />
            <p>Start a new session in {request?.apps.filter((app) => app !== 'Eavesy command line').join(', ')} to use Eavesy there.</p>
            <a href="/app/agents" className={PRIMARY}>See your computers</a>
          </div>
        ) : status === 'allowed' ? (
          <p role="status" className="mt-4 flex items-center justify-center gap-2 text-sm text-ev-ink-2">
            {error ? null : <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{error ?? 'Setting up its agents'}
          </p>
        ) : status === 'denied' ? (
          <p className="mt-4 text-center text-sm text-ev-ink-2">Nothing on that computer was changed. You can close this page.</p>
        ) : request ? (
          <form className="mt-6 grid gap-5" onSubmit={(event) => { event.preventDefault(); void answer(access); }}>
            <p className="text-center text-sm text-ev-ink">
              The command shows <strong className="font-mono text-base tracking-wider">{code}</strong>. Continue only if you just ran it yourself and the codes match.
            </p>
            {request.sameNetwork === false ? (
              <p role="alert" className="flex gap-2 rounded-[var(--ev-r-pop)] bg-ev-warn-soft p-3 text-[13px] text-ev-warn-ink">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                That computer is on a different network than this browser. If it isn’t yours, someone else would get into your library.
              </p>
            ) : null}
            <label className="grid gap-1 text-sm font-semibold text-ev-ink">
              Name
              <input className={`${appInput} font-normal`} value={name} maxLength={30} required disabled={busy} onChange={(event) => setName(event.target.value)} />
              <span className="text-[13px] font-normal text-ev-ink-2">What you call it, such as “Mac mini”. Your agents use this name too.</span>
            </label>
            <div className="text-sm">
              <p className="font-semibold text-ev-ink">Connects</p>
              <p className="mt-0.5 text-ev-ink-2">{request.apps.join(', ')}</p>
            </div>
            <fieldset className="grid gap-2" disabled={busy}>
              <legend className="mb-2 text-sm font-semibold text-ev-ink">What may they do?</legend>
              {CHOICES.map((one) => (
                <label key={one.access} className="flex cursor-pointer items-start gap-3 rounded-[var(--ev-r-pop)] border border-ev-line bg-ev-raised p-3 text-sm has-[:checked]:border-ev-coat">
                  <input type="radio" name="access" className="mt-0.5 h-4 w-4 shrink-0" checked={access === one.access} onChange={() => setAccess(one.access)} />
                  <span>
                    <span className="block font-medium text-ev-ink">{one.label}</span>
                    <span className="mt-0.5 block text-[13px] leading-snug text-ev-ink-2">{one.about}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            {error ? <p role="alert" className="text-sm text-ev-warn-ink">{error}</p> : null}
            <div className="grid grid-cols-2 gap-3">
              <button type="button" onClick={() => void answer('deny')} disabled={busy} className={SECONDARY}>Cancel</button>
              <button type="submit" disabled={busy} className={PRIMARY}>{busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}Allow</button>
            </div>
          </form>
        ) : error ? (
          <p role="alert" className="mt-3 text-center text-sm text-ev-warn-ink">{error}</p>
        ) : (
          <Loader2 className="mx-auto mt-4 h-5 w-5 animate-spin text-ev-ink-2" aria-hidden />
        )}
      </div>
      {authError || (status && status !== 'waiting') ? null : (
        <button type="button" onClick={() => void signOut({ redirectUrl: signInRedirectHref(pathFor(code)) })} className="mt-5 text-xs text-ev-ink-2 underline underline-offset-2 hover:text-ev-ink">
          Use a different account
        </button>
      )}
    </main>
  );
}
