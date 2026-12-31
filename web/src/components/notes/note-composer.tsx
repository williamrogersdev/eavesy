'use client';

import { Check, FileText, StickyNote } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from '@/components/ui/app-link';
import { appButton } from '@/components/ui/app-page';
import { createNote } from '@/lib/api/use-captures';
import type { ProjectSummary } from '@/lib/api/projects';
import { cn } from '@/lib/utils';
import { type AutoMarker, autoMarkerOf, continueList, editLikeTyping, settleAutoMarker } from './list-continue';
import { droppedText, NOTE_DROP_MAX_BYTES } from './dropped-text';

/**
 * Write a note in the web app: type it, paste it, or drop a text file on it.
 * It saves with ⌘↵ and stays open for the next one, with a link to the note
 * just saved, so a few things can be put down in a row.
 */
export function NoteComposer({ projects, defaultProjectId, onSaved, onClose }: {
  projects: ProjectSummary[];
  /** The project the library is showing, if any. */
  defaultProjectId: string | null;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState('');
  const [projectId, setProjectId] = useState(defaultProjectId ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ id: string; title: string } | null>(null);
  const [over, setOver] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const autoMarker = useRef<AutoMarker | null>(null);

  useEffect(() => { field.current?.focus(); }, []);
  // The field grows with the note, so a long one is read on the page and not in a scrolling box.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
    if (caret.current !== null) {
      el.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  }, [draft]);

  const save = async () => {
    if (busy || !draft.trim()) return;
    setBusy(true);
    setError(null);
    let result: Awaited<ReturnType<typeof createNote>>;
    try {
      result = await createNote({ text: draft, folderId: projectId || null });
    } catch {
      // The draft stays in the box to save again.
      setError("Couldn't reach Eavesy, so the note isn't saved yet. Try again.");
      return;
    } finally {
      setBusy(false);
    }
    if (!result.ok) { setError(result.message); return; }
    setSaved({ id: result.id, title: result.title });
    setDraft('');
    onSaved();
    field.current?.focus();
  };

  const takeFiles = async (files: FileList | File[]) => {
    const read = await droppedText([...files]);
    if (read.skipped.length) {
      setError(`${read.skipped.join(', ')} ${read.skipped.length === 1 ? 'is' : 'are'} not a text file under ${NOTE_DROP_MAX_BYTES / 1024 / 1024} MB, so ${read.skipped.length === 1 ? 'it was' : 'they were'} left out. Use Import for recordings and pictures.`);
    } else setError(null);
    if (!read.text) return;
    setSaved(null);
    setDraft((current) => (current.trim() ? `${current.trimEnd()}\n\n${read.text}` : read.text));
  };

  return (
    <section
      aria-label="New note"
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setOver(false);
        void takeFiles(e.dataTransfer.files);
      }}
      className={cn(
        'rounded-[var(--ev-r-card)] border bg-ev-paper transition-colors',
        over ? 'border-ev-coat bg-[var(--ev-hover)]' : 'border-ev-ink/25',
      )}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-ev-line px-4 py-2.5">
        <h2 className="inline-flex items-center gap-1.5 text-sm font-medium">
          <StickyNote className="h-4 w-4 text-ev-ink-2" /> New note
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-xs text-ev-ink-2">
            Project
            <select
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              className="max-w-[12rem] rounded-md border border-ev-line bg-ev-paper px-1.5 py-1 text-xs text-ev-ink"
            >
              <option value="">None</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <button type="button" className={appButton('ghost', 'sm')} onClick={onClose} disabled={busy}>
            {draft.trim() ? 'Discard' : 'Close'}
          </button>
          <button type="button" className={appButton('primary', 'sm')} onClick={() => void save()} disabled={busy || !draft.trim()}>
            <Check className="h-3.5 w-3.5" /> {busy ? 'Saving…' : 'Save'} <kbd className="ml-1 text-[11px] opacity-70">⌘↵</kbd>
          </button>
        </div>
      </header>
      {projects.some((p) => p.id === projectId && (p.access === 'work' || p.access === 'manage'))
        ? <p className="px-4 pt-2 text-xs text-ev-ink-2">The other people in this project will read this note, and so will their agents.</p>
        : null}
      <div className="px-4 py-3">
        <textarea
          ref={field}
          value={draft}
          aria-label="Note text"
          dir="auto"
          spellCheck
          readOnly={busy}
          placeholder="Type, paste, or drop a text file here. Markdown works: # heading, - list, - [ ] task."
          onChange={(e) => {
            const next = e.target.value;
            // A marker typed or pasted right after the one Return added replaces it.
            if (autoMarker.current) {
              const settled = settleAutoMarker(next, e.target.selectionStart, autoMarker.current);
              autoMarker.current = settled.auto;
              if (settled.value !== next) {
                const el = e.target;
                const typed = next;
                // After this change has landed, so the removal is its own step for Undo.
                queueMicrotask(() => {
                  if (editLikeTyping(el, typed, settled)) return;
                  caret.current = settled.caret;
                  setDraft(settled.value);
                });
              }
            }
            setDraft(next); if (next) setSaved(null); }}
          onPaste={(e) => {
            // A copied file is put in as its text; copied words paste as they always do.
            if (e.clipboardData.files.length && !e.clipboardData.getData('text/plain')) {
              e.preventDefault();
              void takeFiles(e.clipboardData.files);
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(); return; }
            if (e.key === 'Escape' && !draft.trim()) { e.preventDefault(); onClose(); return; }
            if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
              const el = e.currentTarget;
              if (el.selectionStart !== el.selectionEnd) return;
              const next = continueList(el.value, el.selectionStart);
              if (!next) return;
              e.preventDefault();
              const before = el.value;
              if (!editLikeTyping(el, before, next)) {
                caret.current = next.caret;
                setDraft(next.value);
              }
              autoMarker.current = autoMarkerOf(before, next);
            }
          }}
          className="block min-h-[6rem] w-full resize-none overflow-hidden whitespace-pre-wrap break-words bg-transparent text-[15px] leading-7 text-ev-ink caret-[var(--ev-coat)] !outline-none placeholder:text-ev-ink-2"
        />
      </div>
      {error || saved ? (
        <footer className="flex flex-wrap items-center gap-2 border-t border-ev-line px-4 py-2 text-xs" role="status">
          {error ? <span className="text-ev-ink">{error}</span> : null}
          {saved ? (
            <>
              <span className="inline-flex items-center gap-1 font-medium text-ev-ink">
                <FileText className="h-3.5 w-3.5" /> Saved “{saved.title}”
              </span>
              <Link href={`/app/captures/${saved.id}`} className="font-medium text-ev-coat underline underline-offset-2">Open note</Link>
            </>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}
