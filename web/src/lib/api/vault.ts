import type { NoteFile, VaultLogPage, VaultView } from '@/server/vault';

export type { NoteFile, VaultLogPage, VaultView };
export type LogEntry = VaultLogPage['entries'][number];
export interface NoteAround {
  files: NoteFile[];
  links: { title: string; id: string | null }[];
  linked_from: { id: string; title: string }[];
  history: LogEntry[];
}

/** The server's own words when it has some for a person, and otherwise ours. */
export async function vaultApi<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/vault${path}`, { cache: 'no-store', ...init }).catch(() => null);
  const body = (await response?.json().catch(() => null)) as (T & { error?: unknown }) | null | undefined;
  if (!response?.ok || !body) throw new Error(typeof body?.error === 'string' && body.error.includes(' ') ? body.error : 'Eavesy could not do that. Try again.');
  return body;
}

export const vaultWhen = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
