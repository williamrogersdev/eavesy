import type { AnyRouter } from '@tanstack/react-router';

/**
 * Where each visit to Home and to the Agents page was left. The router does this for the other pages (see router.tsx), but
 * restores a page as soon as it has rendered, and these load what they show after that.
 */
const SAVED = 'eavesy-scroll-places';
const SAVED_MAX = 200;

type Visit = { href: string; state: { __TSR_key?: string } };
/** The visit's entry in the browser's history: the same page followed to twice is two places. */
export const visitKey = (visit: Visit) => visit.state.__TSR_key ?? visit.href;
/** The app scrolls inside its shell, not the window. */
export const appContent = () => document.getElementById('app-content');
export const restoresItself = (visit: { pathname: string }) => /^\/app(\/agents)?\/?$/.test(visit.pathname);

let places = new Map<string, number>();
/**
 * The visit the page is showing. While it loads it is short, so where it stands says nothing about where it
 * was left; and it can be a step ahead of the router, which still names the last one.
 */
let onScreen: { key: string; ready: boolean } | null = null;

export const placeOf = (key: string) => places.get(key);

export function showing(key: string, ready: boolean) {
  const shown = { key, ready };
  onScreen = shown;
  return () => {
    if (onScreen === shown) onScreen = null;
  };
}

function keep(key: string) {
  const content = appContent();
  if (!content || !onScreen?.ready || onScreen.key !== key) return;
  // Newest last, so the oldest are the ones dropped.
  places.delete(key);
  places.set(key, content.scrollTop);
}

/** Call once, in the browser. */
export function keepPlaces(router: AnyRouter) {
  try {
    places = new Map(JSON.parse(sessionStorage.getItem(SAVED) ?? '[]') as [string, number][]);
  } catch {
    // Blocked or unreadable storage costs the places from before a reload.
  }
  router.subscribe('onBeforeLoad', ({ fromLocation, toLocation }) => {
    if (fromLocation && visitKey(fromLocation) !== visitKey(toLocation)) keep(visitKey(fromLocation));
  });
  router.subscribe('onRendered', ({ toLocation, pathChanged }) => {
    // The router leaves such a page alone, and with it the window, which scrolls too when it is very short.
    if (pathChanged && restoresItself(toLocation)) scrollTo({ top: 0 });
  });
  addEventListener('pagehide', () => {
    if (onScreen) keep(onScreen.key);
    try {
      sessionStorage.setItem(SAVED, JSON.stringify([...places].slice(-SAVED_MAX)));
    } catch {
      // As above.
    }
  });
}
