import { type FormEvent, type ReactNode, useState } from 'react';
import { AppAlert, appButton, appInput } from '@/components/ui/app-page';
import { cn } from '@/lib/utils';
import type { TaskSummary } from '@/server/agent-tasks';

export class RequestError extends Error {}

export async function api<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
  const result = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !result) throw new RequestError(result?.error && result.error.includes(' ') ? result.error : 'Eavesy could not do that. Try again.');
  return result;
}

/** One state in words, with who has it: colour only repeats it. */
function state(task: TaskSummary): { text: string; tone: string } {
  if (task.replaced_by) return { text: 'Replaced', tone: 'bg-ev-well text-ev-ink-2' };
  if (task.kind === 'decision') return { text: 'Decided', tone: 'bg-ev-leaf-soft text-ev-leaf' };
  if (task.kind === 'question' && task.status === 'done') return { text: 'Answered', tone: 'bg-ev-leaf-soft text-ev-leaf' };
  if (task.status === 'done') return { text: 'Done', tone: 'bg-ev-leaf-soft text-ev-leaf' };
  if (task.status === 'cancelled') return { text: 'Cancelled', tone: 'bg-ev-well text-ev-ink-2' };
  if (task.for_agent?.toLowerCase() === 'user') return { text: 'Waiting for you', tone: 'bg-ev-warn-soft text-ev-warn-ink' };
  if (task.holder && task.claimable) return { text: `${task.holder} went quiet`, tone: 'bg-ev-warn-soft text-ev-warn-ink' };
  if (task.status === 'blocked') return { text: `${task.holder ?? 'An agent'} is blocked`, tone: 'bg-ev-warn-soft text-ev-warn-ink' };
  if (task.status === 'working') return { text: `${task.holder ?? 'An agent'} is working`, tone: 'bg-ev-coat-soft text-ev-coat' };
  return { text: task.for_agent ? `Waiting for ${task.for_agent}` : 'Waiting for an agent', tone: 'bg-ev-well text-ev-ink' };
}

export function Status({ task }: { task: TaskSummary }) {
  const { text, tone } = state(task);
  return <span className={cn('inline-block max-w-full truncate rounded-full px-2.5 py-0.5 text-xs font-bold', tone)}>{text}</span>;
}

export const when = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function TaskList({ tasks, label, onOpen, hideProject }: { tasks: TaskSummary[]; label: string; onOpen: (id: string) => void; hideProject?: boolean }) {
  return (
    <ul aria-label={label} className="divide-y divide-ev-line overflow-hidden rounded-[var(--ev-r-panel)] bg-ev-raised shadow-[0_0_0_0.5px_var(--ev-line-strong)]">
      {tasks.map((task) => (
        <li key={task.id}>
          <button type="button" onClick={() => onOpen(task.id)} className="flex min-h-14 w-full flex-col items-start gap-1.5 px-4 py-3 text-left hover:bg-[var(--ev-hover)] sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <span className="min-w-0 max-w-full">
              <span className="block truncate font-round text-[15px] font-bold text-ev-ink">{task.title}</span>
              <span className="block truncate text-[13px] text-ev-ink-2">
                From {task.created_by}{task.project && !hideProject ? ` · ${task.project}` : ''} · Updated {when(task.updated_at)}
              </span>
            </span>
            <span className="min-w-0 max-w-full sm:max-w-[45%]"><Status task={task} /></span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="grid gap-1 text-sm font-bold text-ev-ink">
      {label}
      {children}
      {hint ? <span className="text-xs font-normal text-ev-ink-2">{hint}</span> : null}
    </label>
  );
}
export const area = cn(appInput, 'h-auto min-h-24 py-2 font-normal');

export function NewTask({ onClose, onCreated, project }: { onClose: () => void; onCreated: (id: string) => void; /** A project's id, for a task in it. */ project?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const task = await api<TaskSummary>('/api/agent-tasks', { action: 'create', title: form.get('title'), brief: form.get('brief'), forAgent: form.get('forAgent') || undefined, project });
      onCreated(task.id);
    } catch (cause) {
      setError(cause instanceof RequestError ? cause.message : 'Could not create the task. Try again.');
      setBusy(false);
    }
  }
  return (
    <form onSubmit={(event) => void submit(event)} className="grid gap-4 rounded-[var(--ev-r-panel)] bg-ev-raised p-4 shadow-[0_0_0_0.5px_var(--ev-line-strong)]">
      <Field label="Task"><input name="title" required maxLength={160} autoFocus className={cn(appInput, 'font-normal')} /></Field>
      <Field label="Details" hint="The goal, what is already known, and what finished looks like."><textarea name="brief" required maxLength={20_000} className={area} /></Field>
      <Field label="Meant for (optional)" hint="An agent’s name, such as Codex. Any agent can still take it."><input name="forAgent" maxLength={60} className={cn(appInput, 'font-normal')} /></Field>
      {error ? <AppAlert>{error}</AppAlert> : null}
      <p className="text-xs text-ev-ink-2">Agents don’t start by themselves. Ask one to look at its Eavesy shared tasks.</p>
      <div className="flex gap-2">
        <button type="submit" disabled={busy} className={appButton('primary')}>{busy ? 'Adding…' : 'Add task'}</button>
        <button type="button" onClick={onClose} className={appButton('ghost')}>Cancel</button>
      </div>
    </form>
  );
}
