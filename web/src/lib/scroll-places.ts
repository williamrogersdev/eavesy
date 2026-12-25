import type { AnyRouter } from '@tanstack/react-router';

/**
 * Where each visited page was left. The app scrolls inside its shell, not the window, and the router can
 * either send that element to the top or restore it, not both: told to do the first, it undoes the second.
 * So the router does the first (see router.tsx), and this puts a page returned to back where it was.
 */
const SAVED = 'eavesy-scroll-places';
const SAVED_MAX = 200;

type Visit = { href: string; state: { __TSR_key?: string } };
/** The visit's entry in the browser's history: the same page followed to twice is two places. */
export const visitKey = (visit: Visit) => visit.state.__TSR_key ?? visit.href;
export const appContent = () => document.getElementById('app-content');

/** Agent work restores its own, once what it loads is there to scroll. */
export const restoresItself = (visit: { pathname: string }) => /^\/app\/agents\/?$/.test(visit.pathname);

let places = new Map<string, number>();
/**
 * The visit a page that restores itself is showing. While it loads it is short, so where it stands says
 * nothing about where it was left; and it can be a step ahead of the router, which still names the last one.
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
  if (!content || (onScreen && (onScreen.key !== key || !onScreen.ready))) return;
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
  // A visit not made before has no place: another page is then at its top already, and a new address
  // for the same page leaves it where it is.
  const putBack = (visit: Visit & { pathname: string }) => {
    const place = restoresItself(visit) ? undefined : placeOf(visitKey(visit));
    if (place !== undefined) appContent()?.scrollTo({ top: place });
  };
  // Subscribed after the router's own handler, so it runs after it.
  router.subscribe('onRendered', ({ toLocation, pathChanged }) => {
    // The router leaves such a page alone, and with it the window, which scrolls too when it is very short.
    if (pathChanged && restoresItself(toLocation)) scrollTo({ top: 0 });
    putBack(toLocation);
  });
  // Two quick presses of Back can lead from one visit to another of the same page, which renders nothing.
  router.subscribe('onResolved', ({ fromLocation, toLocation, hrefChanged }) => {
    if (fromLocation && !hrefChanged && visitKey(fromLocation) !== visitKey(toLocation)) putBack(toLocation);
  });
  addEventListener('pagehide', () => {
    keep(onScreen?.key ?? visitKey(router.state.resolvedLocation ?? router.state.location));
    try {
      sessionStorage.setItem(SAVED, JSON.stringify([...places].slice(-SAVED_MAX)));
    } catch {
      // As above.
    }
  });
}
