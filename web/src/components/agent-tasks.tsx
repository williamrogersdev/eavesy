import { type FormEvent, type ReactNode, useState } from 'react';
import { AppAlert, appButton, appInput } from '@/components/ui/app-page';
import { useProjects } from '@/lib/api/use-projects';
import { cn } from '@/lib/utils';
import type { TaskSummary } from '@/server/agent-tasks';

export class RequestError extends Error {}

export async function api<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
  const result = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !result) throw new RequestError(result?.error && result.error.includes(' ') ? result.error : 'Eavesy could not do that. Try again.');
  return result;
}

export const when = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="grid gap-1 text-[13px] font-medium text-ev-ink">
      {label}
      {children}
      {hint ? <span className="text-xs font-normal text-ev-ink-2">{hint}</span> : null}
    </label>
  );
}
export const area = cn(appInput, 'h-auto min-h-24 py-2 font-normal');

export function NewTask({ onClose, onCreated, project }: { onClose: () => void; onCreated: (id: string) => void; /** A project's id, for a ticket in it. */ project?: string }) {
  const { data: projects } = useProjects();
  const [place, setPlace] = useState(project ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const task = await api<TaskSummary>('/api/agent-tasks', { action: 'create', title: form.get('title'), brief: form.get('brief'), forAgent: form.get('forAgent') || undefined, project: place || undefined });
      onCreated(task.id);
    } catch (cause) {
      setError(cause instanceof RequestError ? cause.message : 'Could not create the ticket. Try again.');
      setBusy(false);
    }
  }
  return (
    <form aria-label="New ticket" onSubmit={(event) => void submit(event)} className="grid max-w-2xl gap-3 rounded-[var(--ev-r-panel)] border border-ev-line-strong p-4">
      <Field label="Title"><input name="title" required maxLength={160} autoFocus className={cn(appInput, 'font-normal')} /></Field>
      <Field label="Details"><textarea name="brief" required maxLength={20_000} className={area} /></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Project">
          <select value={place} onChange={(event) => setPlace(event.target.value)} className={cn(appInput, 'font-normal')}>
            <option value="">No project</option>
            {(projects ?? []).map((one) => <option key={one.id} value={one.id}>{one.name}</option>)}
          </select>
        </Field>
        <Field label="Agent (optional)"><input name="forAgent" maxLength={60} placeholder="Any" className={cn(appInput, 'font-normal')} /></Field>
      </div>
      {error ? <AppAlert>{error}</AppAlert> : null}
      <div className="flex gap-2">
        <button type="submit" disabled={busy} className={appButton('primary')}>{busy ? 'Adding…' : 'Add ticket'}</button>
        <button type="button" onClick={onClose} className={appButton('ghost')}>Cancel</button>
      </div>
    </form>
  );
}
