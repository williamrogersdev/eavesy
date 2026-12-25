import { createRouter as createTanStackRouter } from '@tanstack/react-router';
import { appContent, keepPlaces, restoresItself } from './lib/scroll-places';
import { routeTree } from './routeTree.gen';

export function getRouter() {
  // A filter or a tab changes the address of the page it is on, which then stays where it is.
  let anotherPage = true;
  const router = createTanStackRouter({
    routeTree,
    defaultPreload: 'intent',
    scrollRestoration: ({ location }) => !restoresItself(location),
    // The app scrolls inside its shell. Named here, another page opens at its top instead of taking
    // over the last one's position. keepPlaces then returns a page gone back to to where it was.
    scrollToTopSelectors: [() => (anotherPage ? appContent() : null)],
    defaultPreloadStaleTime: 0,
    defaultNotFoundComponent: () => (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-16 text-center">
        <p className="text-sm font-medium uppercase tracking-wider text-muted-foreground">
          404
        </p>
        <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
        <a href="/" className="text-accent underline-offset-4 hover:underline">
          Back to home
        </a>
      </div>
    ),
  });
  if (typeof window !== 'undefined') {
    router.subscribe('onBeforeLoad', ({ fromLocation, pathChanged }) => {
      anotherPage = !fromLocation || pathChanged;
    });
    keepPlaces(router);
  }
  return router;
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
