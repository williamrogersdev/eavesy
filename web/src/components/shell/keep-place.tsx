import { useLayoutEffect, useRef, useState } from 'react';
import { appContent, placeOf, showing } from '@/lib/scroll-places';

/** Opens what it is shown with at the top, or, on the way back, where it was left, once its content is there to scroll. */
export function KeepPlace({ visit, ready }: { visit: string | null; ready: boolean }) {
  const [start] = useState(() => (visit === null ? 0 : (placeOf(visit) ?? 0)));
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (visit === null) return;
    const content = appContent();
    if (!opened.current) content?.scrollTo({ top: ready ? start : 0 });
    // Someone who has moved on while it loaded, to write a new task say, is left where they are.
    else if (ready && start && !content?.scrollTop) content?.scrollTo({ top: start });
    opened.current = true;
    return showing(visit, ready);
  }, [ready, visit, start]);
  return null;
}
