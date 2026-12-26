import { Outlet, createFileRoute, redirect } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { Link } from '@/components/ui/app-link';
import { AppShell } from '@/components/shell/app-shell';
import { getDb } from '@/db/client';
import * as usersRepo from '@/db/repo/users';
import { resolveActor } from '@/server/auth';
import { appGateRecentlyPassed, forgetAppGatePass, rememberAppGatePass } from '@/lib/app-gate';

const getAppGate = createServerFn({ method: 'GET' }).handler(async () => {
  let actor: Awaited<ReturnType<typeof resolveActor>> | null = null;
  try {
    actor = await resolveActor();
  } catch {
    actor = null;
  }
  if (!actor) return { redirectTo: '/sign-in' as const };

  const user = actor.user ?? (await usersRepo.getById(getDb(), actor.userId));
  if (!user?.onboardingCompletedAt) return { redirectTo: '/onboarding' as const };

  return { redirectTo: null };
});

export const Route = createFileRoute('/app')({
  beforeLoad: async ({ location }) => {
    // Client-side moves within /app reuse a pass from the last minute; see app-gate.ts.
    if (appGateRecentlyPassed()) return;
    const { redirectTo } = await getAppGate();
    if (!redirectTo) {
      rememberAppGatePass();
      return;
    }
    forgetAppGatePass();
    const href = `${redirectTo}?redirect_url=${encodeURIComponent(location.href)}`;
    throw redirect({ href });
  },
  head: () => ({
    meta: [{ name: 'robots', content: 'noindex, nofollow' }],
  }),
  component: AppLayout,
  // Without its own, the router shows the root's page: no sidebar, and no sign-in check first.
  notFoundComponent: AppNotFound,
});

function AppLayout() {
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

function AppNotFound() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-16 text-center">
      <p className="text-sm font-medium uppercase tracking-wider text-muted-foreground">404</p>
      <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
      <Link href="/app" className="text-accent underline-offset-4 hover:underline">
        Back to Library
      </Link>
    </div>
  );
}
