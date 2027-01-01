const MINUTE = 60_000;

/** How long ago, as short as a row allows: "now", "5m", "3h", "2d", then the date. */
export function ago(at: string | number, now = Date.now()): string {
  const then = typeof at === 'number' ? at : Date.parse(at);
  const minutes = Math.floor((now - then) / MINUTE);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;
  return new Date(then).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
