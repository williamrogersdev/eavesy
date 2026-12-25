type Session = { id: number; name: string; origin?: { cwd?: string | null; agent?: string | null } | null };

/**
 * Its name, and whose session it is when the other agent has one in the same
 * folder or with the same name. The branch in a name ("eavesy on main") tells
 * two folders apart, not two agents in one.
 */
export function nameOf(item: Session, items: Session[]): string {
  const { agent, cwd } = item.origin ?? {};
  const shared = !!agent && items.some((other) =>
    !!other.origin?.agent && other.origin.agent !== agent && (other.name === item.name || (!!cwd && other.origin.cwd === cwd)));
  return shared ? `${item.name} (${agent === 'codex' ? 'Codex' : 'Claude'})` : item.name;
}
