import { Download, Loader2, Paperclip, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { NoteMarkdown } from '@/components/notes/note-markdown';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppSection, appButton } from '@/components/ui/app-page';
import { saveNoteText } from '@/lib/api/use-captures';
import { type NoteAround, vaultApi, vaultWhen } from '@/lib/api/vault';
import { formatBytes } from '@/lib/utils';

/** What is kept with a note. `version` changes when the note does, so its history and links are read again. */
export function useNoteAround(id: string, isNote: boolean, version: unknown) {
  const [around, setAround] = useState<NoteAround | null>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const request = ++latest.current;
    const next = await vaultApi<NoteAround>(`/notes/${encodeURIComponent(id)}`).catch(() => null);
    if (latest.current !== request) return;
    setFailed(!next);
    if (next) setAround(next);
  }, [id]);
  useEffect(() => {
    if (isNote) void reload();
  }, [isNote, reload, version]);
  return { around, failed, reload };
}

/** Under a note: its files, the notes around it, and what happened to it, with the text before each rewrite. */
export function NoteAroundPanel({ id, updatedAt, canEdit = true, mine = true, around, failed, reload, onRestored }: {
  id: string;
  updatedAt: number | null;
  canEdit?: boolean;
  /** Only the note's owner removes its files. */
  mine?: boolean;
  around: NoteAround | null;
  failed: boolean;
  reload: () => Promise<void>;
  onRestored: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);
  const [earlier, setEarlier] = useState<{ version: number; text: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const doing = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Eavesy could not do that. Try again.');
    } finally {
      setBusy(false);
    }
  };
  const add = (files: File[]) =>
    doing(async () => {
      try {
        for (const file of files) await vaultApi(`/notes/${encodeURIComponent(id)}?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
      } finally {
        await reload();
      }
    });
  const restore = (text: string) =>
    doing(async () => {
      const saved = await saveNoteText(id, text, updatedAt);
      if (!saved.ok) throw new Error(saved.reason === 'conflict' ? 'The note changed since you opened it. Reload the page and try again.' : saved.message);
      setEarlier(null);
      onRestored();
      await reload();
    });

  if (!around) return failed ? <AppAlert>This note’s files and history could not be loaded. <button type="button" className="underline" onClick={() => void reload()}>Try again</button></AppAlert> : null;
  const missing = around.links.filter((link) => !link.id);
  return (
    <>
      {error ? <AppAlert>{error}</AppAlert> : null}
      <AppSection
        title="Files"
        action={!canEdit ? undefined :
          <>
            <input ref={input} type="file" multiple className="hidden" aria-label="Add files" onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ''; if (files.length) void add(files); }} />
            <button type="button" className={appButton('secondary', 'sm')} disabled={busy} onClick={() => input.current?.click()}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />} Add file
            </button>
          </>
        }
      >
        {around.files.length ? (
          <ul className="flex flex-col divide-y divide-ev-line">
            {around.files.map((file) => (
              <li key={file.id} className="flex items-center gap-2 py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-ev-ink">{file.name}</p>
                  <p className="text-xs text-ev-ink-2">{formatBytes(file.bytes)} · {file.added_by === 'the user' ? 'You' : file.added_by} · {vaultWhen(file.added_at)}</p>
                </div>
                {removing === file.id ? (
                  <>
                    <button type="button" className={appButton('ghost', 'sm')} disabled={busy} onClick={() => setRemoving(null)}>Keep</button>
                    <button type="button" className={appButton('danger', 'sm')} disabled={busy} onClick={() => void doing(async () => { await vaultApi(`/files/${file.id}`, { method: 'DELETE' }); setRemoving(null); await reload(); })}>Remove for good</button>
                  </>
                ) : (
                  <>
                    <a href={`/api/vault/files/${file.id}`} download={file.name} aria-label={`Download ${file.name}`} className={appButton('ghost', 'sm')}><Download className="h-3.5 w-3.5" /></a>
                    {mine ? <button type="button" aria-label={`Remove ${file.name}`} className={appButton('ghost', 'sm')} onClick={() => setRemoving(file.id)}><Trash2 className="h-3.5 w-3.5" /></button> : null}
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : <p className="text-sm text-ev-ink-2">No files yet.{canEdit ? ' You and your agents can keep up to 25 MB each here.' : ''}</p>}
      </AppSection>
      {around.linked_from.length || missing.length ? (
        <AppSection title="Links">
          {around.linked_from.length ? (
            <p className="text-sm text-ev-ink-2">Linked from {around.linked_from.map((note, i) => <span key={note.id}>{i ? ', ' : ''}<Link href={`/app/captures/${note.id}`} className="font-medium text-ev-coat hover:text-ev-coat-hover">{note.title}</Link></span>)}</p>
          ) : null}
          {missing.length ? <p className="text-sm text-ev-ink-2">No note is called {missing.map((link) => `“${link.title}”`).join(', ')} yet.</p> : null}
        </AppSection>
      ) : null}
      {around.history.length ? (
        <AppSection title="History">
          <ol className="flex flex-col divide-y divide-ev-line">
            {around.history.map((entry, i) => {
              const version = 'earlier_version' in entry ? entry.earlier_version : undefined;
              const open = version !== undefined && earlier?.version === version;
              return (
                <li key={`${entry.at}:${i}`} className="py-2 text-sm">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-ev-ink"><strong className="font-semibold">{entry.who === 'the user' ? 'You' : entry.who}</strong> {entry.did} this note</p>
                      {entry.text ? <p className="line-clamp-2 break-words text-ev-ink-2">{entry.text}</p> : null}
                      <p className="text-xs text-ev-ink-2">{vaultWhen(entry.at)}{entry.teammate && entry.teammate !== entry.who ? ` · for ${entry.teammate}` : ''}</p>
                    </div>
                    {version === undefined ? null : (
                      <button type="button" aria-expanded={open} className={appButton('ghost', 'sm')} disabled={busy} onClick={() => (open ? setEarlier(null) : void doing(async () => setEarlier({ version, text: (await vaultApi<{ text: string }>(`/notes/${encodeURIComponent(id)}?version=${version}`)).text })))}>
                        {open ? 'Hide' : 'See before'}
                      </button>
                    )}
                  </div>
                  {open && earlier ? (
                    <div className="mt-2 rounded-[var(--ev-r-ctl)] bg-ev-well p-3">
                      <div className="max-h-96 overflow-y-auto"><NoteMarkdown text={earlier.text} /></div>
                      {canEdit ? <button type="button" className={`${appButton('secondary', 'sm')} mt-3`} disabled={busy} onClick={() => void restore(earlier.text)}>Bring this version back</button> : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ol>
        </AppSection>
      ) : null}
    </>
  );
}
