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

/**
 * The card's title, as a sentence that names who's asking: “Claude wants to run
 * a command”. Summaries start with a verb, so they read on from the name when
 * spoken (“eavesy: wants to…”). One that is already a sentence stays as it is,
 * and so does a message from an app you connected.
 */
export function titleOf(item: { kind: string; summary: string | null; request?: { questions: unknown[] } | null }, agent: string, remote: boolean): string {
  const asked = item.request?.questions.length ?? 0;
  if (asked) return asked === 1 ? `${agent} has a question` : `${agent} has ${asked} questions`;
  const summary = item.summary?.trim();
  if (!summary) return item.kind === 'approval' ? `${agent} needs your approval` : item.kind === 'question' ? `${agent} has a question` : `${agent} finished`;
  return !remote && /^[a-z]+[\s:]/.test(summary) ? `${agent} ${summary}` : summary;
}
