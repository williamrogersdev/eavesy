import { redirect } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { refreshClerkSession, tryOneShotReload } from '@/lib/auth-fetch';
import { resolveActor } from '@/server/auth';

export type ConnectAuthStatus = 'signed-in' | 'signed-out' | 'error';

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

async function runCheck(): Promise<ConnectAuthStatus> {
  try {
    return await checkConnectAuth();
  } catch {
    return 'error';
  }
}

export async function requireConnectAuth(returnTo: string, reloadKey: string): Promise<void> {
  let status = await runCheck();
  if (status !== 'signed-in' && typeof window !== 'undefined') {
    if (await refreshClerkSession()) {
      status = await runCheck();
    }
    if (status === 'error' && tryOneShotReload(reloadKey, returnTo)) {
      // Keep beforeLoad pending while the browser reloads so the route component
      // never mounts and fires racing API calls.
      await new Promise<never>(() => {});
    }
  }
  if (status !== 'signed-in') {
    throw redirect({ href: signInRedirectHref(returnTo) });
  }
}
