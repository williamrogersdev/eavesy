import { describe, expect, test } from 'bun:test';
import { createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The shape of `/app`: a parent route whose `beforeLoad` asks the server, the
 * Library filtered through its search, and another page beside it.
 *
 * On @tanstack/react-router 1.170.15, a load replaced by a newer one still
 * published when it finished, and what it published was the newer page, not
 * loaded yet. React then had nothing to wait on and the app went blank. The
 * same clicks in a real browser: `test/ux/overlapping-navigation.spec.ts`.
 */
function appLikeRouter(gate: () => Promise<void>) {
  const root = createRootRoute();
  const app = createRoute({ getParentRoute: () => root, path: 'app', beforeLoad: gate });
  const library = createRoute({ getParentRoute: () => app, path: '/' });
  // Real pages load their code separately; a loader makes this one start out unloaded too.
  const projects = createRoute({ getParentRoute: () => app, path: 'projects', loader: () => 'loaded' });
  return createRouter({
    routeTree: root.addChildren([app.addChildren([library, projects])]),
    history: createMemoryHistory({ initialEntries: ['/app'] }),
    isServer: false,
    origin: 'http://localhost',
    // No loading state may be shown in this test, so every published match is a finished one.
    defaultPendingMs: 60_000,
  });
}

describe('a navigation replaced by a newer one', () => {
  test('never shows the newer page before it has loaded', async () => {
    let gateMs = 0;
    const router = appLikeRouter(() => wait(gateMs));
    await router.load();
    expect(router.state.matches.map((match) => match.status)).toEqual(['success', 'success', 'success']);

    gateMs = 60;
    const unfinished: string[] = [];
    const sample = setInterval(() => {
      for (const match of router.state.matches) {
        if (match.status !== 'success') unfinished.push(`${match.routeId} ${match.status}`);
      }
    }, 1);
    try {
      void router.navigate({ to: '/app', search: { type: 'meeting' } as never });
      await wait(20);
      void router.navigate({ to: '/app/projects' });
      await wait(300);
    } finally {
      clearInterval(sample);
    }

    expect(unfinished).toEqual([]);
    expect(router.state.location.pathname).toBe('/app/projects');
    expect(router.state.matches.map((match) => match.routeId)).toEqual(['__root__', '/app', '/app/projects'] as never);
    expect(router.state.matches.map((match) => match.status)).toEqual(['success', 'success', 'success']);
  });
});
