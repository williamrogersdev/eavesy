import { redirect } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { refreshClerkSession, tryOneShotReload } from '@/lib/auth-fetch';
import { resolveActor } from '@/server/auth';

export type ConnectAuthStatus = 'signed-in' | 'signed-out' | 'error';
export type ConnectCheckResult = 'signed-in' | 'signed-out' | 'server-error' | 'transport-error';
export type ConnectAuthOutcome =
  | { kind: 'ok' }
  | { kind: 'redirect'; href: string }
  | { kind: 'error'; authError: string };

const CONNECT_AUTH_ERROR_MESSAGE =
  'Could not verify your sign-in right now. Reload the page to try again.';

export function signInRedirectHref(returnTo: string): string {
  return `/sign-in?redirect_url=${encodeURIComponent(returnTo)}`;
}

export const checkConnectAuth = createServerFn({ method: 'GET' }).handler(
  async (): Promise<ConnectAuthStatus> => {
    try {
      await resolveActor();
      return 'signed-in';
    } catch (cause) {
      if (cause instanceof Error && cause.message === 'not_authenticated') {
        return 'signed-out';
      }
      return 'error';
    }
  },
);

async function runCheck(): Promise<ConnectCheckResult> {
  try {
    const status = await checkConnectAuth();
    return status === 'error' ? 'server-error' : status;
  } catch {
    return 'transport-error';
  }
}

export async function resolveConnectAuth(opts: {
  returnTo: string;
  reloadKey: string;
  isClient: boolean;
  check: () => Promise<ConnectCheckResult>;
  refresh: () => Promise<boolean>;
  reload: (key: string, href: string) => boolean;
}): Promise<ConnectAuthOutcome> {
  let status = await opts.check();
  if ((status === 'signed-out' || status === 'transport-error') && opts.isClient) {
    if (await opts.refresh()) {
      status = await opts.check();
    }
    if (status === 'transport-error' && opts.reload(opts.reloadKey, opts.returnTo)) {
      // Keep beforeLoad pending while the browser reloads so the route component
      // never mounts and fires racing API calls.
      await new Promise<never>(() => {});
    }
  }
  if (status === 'signed-in') {
    return { kind: 'ok' };
  }
  if (status === 'signed-out') {
    return { kind: 'redirect', href: signInRedirectHref(opts.returnTo) };
  }
  return { kind: 'error', authError: CONNECT_AUTH_ERROR_MESSAGE };
}

export async function requireConnectAuth(
  returnTo: string,
  reloadKey: string,
): Promise<{ authError: string | null }> {
  const outcome = await resolveConnectAuth({
    returnTo,
    reloadKey,
    isClient: typeof window !== 'undefined',
    check: runCheck,
    refresh: () => refreshClerkSession(),
    reload: (key, href) => tryOneShotReload(key, href),
  });
  if (outcome.kind === 'redirect') {
    throw redirect({ href: outcome.href });
  }
  return { authError: outcome.kind === 'error' ? outcome.authError : null };
}
