import { createFileRoute } from '@tanstack/react-router';
import { BadgeCheck, BellRing, ListChecks, Loader2, PencilLine, Search } from 'lucide-react';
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
}

function returnsToText(returnsTo: ConsentRequest['returnsTo']): string {
  if (returnsTo.kind === 'local') return 'When you answer, you go back to the app on this computer.';
  if (returnsTo.kind === 'app') return `When you answer, the ${returnsTo.label} app opens again.`;
  return `When you answer, you go back to ${returnsTo.label}.`;
}

function Permission({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <li className="flex items-start gap-3 text-sm text-ev-ink">
      <span className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-ev-well text-ev-ink-2">{icon}</span>
      <span>{children}</span>
    </li>
  );
}

function ConnectMcpPage() {
  const params = Route.useSearch();
  const { authError } = Route.useRouteContext();
  const signOut = useSignOut();
  const [email, setEmail] = useState<string | null>(null);
  const [request, setRequest] = useState<ConsentRequest | null>(null);
  const [allowWrite, setAllowWrite] = useState(false);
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
        if (!ok) throw new Error(`Its request wasn’t one Eavesy can accept (${optionalString(value.error) ?? 'the request is invalid'}), so nothing was shared with it.`);
        const returnsTo = isRecord(value.returnsTo) ? value.returnsTo : {};
        const kind = returnsTo.kind === 'local' || returnsTo.kind === 'app' ? returnsTo.kind : 'web';
        setRequest({
          clientName: optionalString(value.clientName) ?? 'An app',
          clientHost: optionalString(value.clientHost),
          returnsTo: { kind, label: optionalString(returnsTo.label) ?? '' },
          canWrite: Array.isArray(value.scopes) && value.scopes.includes('write'),
        });
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : 'Something went wrong. Please try again.');
      });
    return () => {
      cancelled = true;
    };
  }, [authError, query, redirectToSignIn]);

  const decide = async (decision: 'approve' | 'deny') => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetchWithSessionRefresh('/api/oauth/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ params, decision, scopes: allowWrite ? ['read', 'write'] : ['read'] }),
      });
      if (response.status === 401) {
        redirectToSignIn();
        return;
      }
      const value: unknown = await response.json().catch(() => null);
      const redirectTo = isRecord(value) ? optionalString(value.redirectTo) : undefined;
      if (!redirectTo) throw new Error('Something went wrong. Please try again.');
      window.location.assign(redirectTo);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  };

  const switchAccount = () => {
    void signOut({ redirectUrl: signInRedirectHref(returnTo) });
  };

  return (
    <main className="flex min-h-dvh items-center justify-center bg-ev-well px-4 py-10">
      <div className="w-full max-w-md rounded-[var(--ev-r-panel)] border border-ev-line bg-ev-paper p-6 shadow-[var(--ev-e-2)] sm:p-8">
        <BrandMark size={40} />
        {authError ? (
          <>
            <h1 className="mt-5 font-round text-xl font-extrabold">Couldn&apos;t check your sign-in</h1>
            <p role="alert" className="mt-2 text-sm text-ev-warn-ink">{authError}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-5 inline-flex h-10 w-full items-center justify-center rounded-full bg-ev-brand font-round text-sm font-bold text-ev-on-brand shadow-[var(--ev-e-2)] hover:bg-ev-brand-hover"
            >
              Reload page
            </button>
          </>
        ) : (
          <>
            <h1 className="mt-5 text-balance font-round text-xl font-extrabold">
              {request ? `Let ${request.clientName} use your Eavesy library?` : error ? 'This app can’t connect' : 'Connecting to Eavesy…'}
            </h1>
            {request ? (
              <>
                {request.clientHost ? (
                  <p className="mt-2 flex items-center gap-1.5 text-xs text-ev-ink-2">
                    <BadgeCheck className="h-3.5 w-3.5 text-ev-leaf" aria-hidden />
                    Published by <span className="font-medium text-ev-ink">{request.clientHost}</span>
                  </p>
                ) : null}
                <p className="mt-4 text-sm text-ev-ink-2">It will be able to:</p>
                <ul className="mt-3 space-y-3">
                  <Permission icon={<Search className="h-3.5 w-3.5" aria-hidden />}>
                    Search and read your meetings, dictations, notes and captures
                  </Permission>
                  <Permission icon={<ListChecks className="h-3.5 w-3.5" aria-hidden />}>
                    Read your action items and projects
                  </Permission>
                  <Permission icon={<BellRing className="h-3.5 w-3.5" aria-hidden />}>
                    Send you a message on your Mac, only if you turn that on in the Eavesy app
                  </Permission>
                </ul>
                {request.canWrite ? (
                  <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-[var(--ev-r-pop)] border border-ev-line p-3 text-sm has-[:checked]:border-ev-line-strong has-[:checked]:bg-ev-well">
                    <input
                      type="checkbox"
                      className="mt-1 h-4 w-4 shrink-0 accent-[var(--ev-coat)]"
                      checked={allowWrite}
                      onChange={(event) => setAllowWrite(event.target.checked)}
                    />
                    <span>
                      <span className="flex items-center gap-1.5 font-medium text-ev-ink">
                        <PencilLine className="h-3.5 w-3.5" aria-hidden /> Also let it make changes
                      </span>
                      <span className="mt-0.5 block text-xs text-ev-ink-2">
                        Save notes, tick off action items, rename and file recordings, and send text to your devices.
                        Leave this off and it can only read.
                      </span>
                    </span>
                  </label>
                ) : null}
              </>
            ) : !error ? (
              <p className="mt-3 flex items-center gap-2 text-sm text-ev-ink-2">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Checking what is asking…
              </p>
            ) : null}
            {error ? <p role="alert" className="mt-3 text-sm text-ev-warn-ink">{error}</p> : null}
            {error && !request ? (
              <p className="mt-2 text-sm text-ev-ink-2">Go back to the app and start connecting again.</p>
            ) : null}
            {request ? (
              <>
                <div className="mt-6 flex gap-2">
                  <button
                    type="button"
                    onClick={() => void decide('deny')}
                    disabled={busy}
                    className="inline-flex h-11 flex-1 items-center justify-center rounded-full border border-ev-line text-sm font-medium hover:bg-[var(--ev-hover)] disabled:opacity-60"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void decide('approve')}
                    disabled={busy}
                    className="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-full bg-ev-brand font-round text-sm font-bold text-ev-on-brand shadow-[var(--ev-e-2)] hover:bg-ev-brand-hover disabled:opacity-60"
                  >
                    {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
                    Allow
                  </button>
                </div>
                <p className="mt-3 text-xs text-ev-ink-2">{returnsToText(request.returnsTo)}</p>
              </>
            ) : null}
            <div className="mt-5 border-t border-ev-line pt-4 text-xs text-ev-ink-2">
              {email ? (
                <p>
                  Signed in as <span className="font-medium text-ev-ink">{email}</span>.{' '}
                  <button type="button" onClick={switchAccount} className="underline underline-offset-2 hover:text-ev-ink">
                    Use a different account
                  </button>
                </p>
              ) : (
                <button type="button" onClick={switchAccount} className="underline underline-offset-2 hover:text-ev-ink">
                  Use a different account
                </button>
              )}
              {request ? (
                <p className="mt-1.5">
                  You can remove this connection at any time in{' '}
                  <a href="/app/integrations" className="underline underline-offset-2 hover:text-ev-ink">Integrations</a>.
                </p>
              ) : null}
            </div>
          </>
        )}
      </div>
    </main>
  );
}
