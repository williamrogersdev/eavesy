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

/** A line without its closing full stop, as the spoken one has it (agents/queue.rs `speech`). */
const plain = (line: string) => line.trim().replace(/\.+$/, '');

/**
 * Whether a spoken line only says what the card already shows: the name and
 * summary, then nothing more, the choices of a question, or the suggestion that
 * started the reply box (`replies`: there is one). Follows agents/queue.rs
 * `speech`; any other line is written out.
 */
export function repeatsCard(line: string, item: { name: string; summary: string | null; suggestion: string | null; request?: { questions: { options?: { label: string }[] }[] } | null }, replies: boolean): boolean {
  if (!item.summary) return false;
  const said = `${item.name}: ${plain(item.summary)}`;
  const intro = line.startsWith(said) ? '' : /^\d+ sessions need you\. First, /.exec(line)?.[0];
  if (intro === undefined || !line.startsWith(said, intro.length)) return false;
  const rest = line.slice(intro.length + said.length).replace(/^\./, '').trim();
  if (!rest) return true;
  // A question's choices, or how many questions, as agents/request.rs `spoken_choices` reads them out.
  const questions = item.request?.questions ?? [];
  if (questions.length > 1) return rest === `${questions.length} questions, on the card.`;
  if (questions.length) return rest === `${(questions[0].options ?? []).map((option) => option.label).join(', or ')}.`;
  return replies && !!item.suggestion && rest === `I'd say: ${plain(item.suggestion)}. Send that?`;
}

/**
 * Whether Later would show another session. It moves the first one behind the
 * others of its kind, so alone it would do nothing you can see.
 */
export function laterMoves(items: { kind: string }[]): boolean {
  const [head, ...others] = items;
  return !!head && head.kind !== 'finished' && others.some((item) => item.kind === head.kind);
}
