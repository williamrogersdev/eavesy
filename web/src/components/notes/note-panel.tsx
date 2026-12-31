'use client';

import { Check, Pencil, StickyNote } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CopyButton } from '@/components/transcript/transcript-panel';
import { appButton } from '@/components/ui/app-page';
import { saveNoteText } from '@/lib/api/use-captures';
import { cn } from '@/lib/utils';
import { type AutoMarker, autoMarkerOf, continueList, editLikeTyping, settleAutoMarker } from './list-continue';
import { NoteMarkdown } from './note-markdown';

/**
 * A written note: read laid out, edited as the plain text it is. The editor is
 * one field that wraps and grows with the note, in the same type as the
 * reading view, so switching between the two doesn't move the words.
 */
export function NotePanel({ id, text, updatedAt, readOnly = false, onSaved, onReload }: {
  id: string;
  text: string;
  readOnly?: boolean;
  /** The change time this text was read at; an edit made elsewhere since is not overwritten. */
  updatedAt: number | null;
  onSaved: (text: string, updatedAt: number | null) => void;
  /** Reads the note again, after it changed somewhere else. */
  onReload: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string; conflict: boolean } | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const autoMarker = useRef<AutoMarker | null>(null);
  const dirty = draft !== text;

  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
    if (caret.current !== null) {
      el.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  }, [draft, editing]);

  useEffect(() => {
    if (!justSaved) return;
    const timer = window.setTimeout(() => setJustSaved(false), 2500);
    return () => window.clearTimeout(timer);
  }, [justSaved]);

  // Leaving the page with unsaved words asks first.
  useEffect(() => {
    if (!editing || !dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [editing, dirty]);

  const start = () => {
    setDraft(text);
    setProblem(null);
    setConfirmDiscard(false);
    setEditing(true);
    requestAnimationFrame(() => {
      const el = field.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };
  const cancel = () => {
    if (dirty && !confirmDiscard) { setConfirmDiscard(true); return; }
    setEditing(false);
    setConfirmDiscard(false);
    setProblem(null);
  };
  const save = async () => {
    if (busy || !draft.trim()) return;
    if (!dirty) { setEditing(false); return; }
    setBusy(true);
    setProblem(null);
    let result: Awaited<ReturnType<typeof saveNoteText>>;
    try {
      result = await saveNoteText(id, draft, updatedAt);
    } catch {
      // The edit stays open with the draft, to save again.
      setProblem({ message: "Couldn't reach Eavesy, so this edit isn't saved yet. Try again.", conflict: false });
      return;
    } finally {
      setBusy(false);
    }
    if (!result.ok) {
      setProblem({ message: result.message, conflict: result.reason === 'conflict' });
      return;
    }
    onSaved(draft, result.updatedAt);
    setEditing(false);
    setJustSaved(true);
  };

  const words = (editing ? draft : text).trim().split(/\s+/).filter(Boolean).length;

  return (
    <section className={cn('rounded-[var(--ev-r-pop)] border bg-ev-paper', editing ? 'border-ev-line-strong' : 'border-ev-line')}>
      <header className="flex items-center justify-between gap-2 border-b border-ev-line px-4 py-2.5">
        <div className="flex items-center gap-2 text-sm font-medium">
          <StickyNote className="h-4 w-4 text-ev-ink-2" />
          {editing ? 'Editing note' : 'Note'}
          <span className="text-xs font-normal text-ev-ink-2">{words.toLocaleString()} {words === 1 ? 'word' : 'words'}</span>
          {justSaved && !editing && (
            <span role="status" className="inline-flex items-center gap-1 text-xs font-medium text-ev-leaf">
              <Check className="h-3.5 w-3.5" /> Saved
            </span>
          )}
        </div>
        {!editing && (
          <div className="flex items-center gap-1.5">
            <CopyButton getText={() => text} label="Copy" />
            {readOnly ? null : (
              <button type="button" onClick={start} className={appButton('secondary', 'sm')}>
                <Pencil className="h-3.5 w-3.5" /> Edit
              </button>
            )}
          </div>
        )}
      </header>

      {editing ? (
        <div className="px-4 py-3">
          <textarea
            ref={field}
            value={draft}
            aria-label="Note text"
            dir="auto"
            spellCheck
            readOnly={busy}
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
            setDraft(next); setConfirmDiscard(false); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(); return; }
              if (e.key === 'Escape') { e.preventDefault(); cancel(); return; }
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
            className="block min-h-[9rem] w-full resize-none overflow-hidden whitespace-pre-wrap break-words bg-transparent text-[15px] leading-7 text-ev-ink caret-[var(--ev-coat)] !outline-none placeholder:text-ev-ink-2"
            placeholder="Write your note"
          />
          {problem && (
            <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-ev-warn-soft px-3 py-2 text-sm text-ev-warn-ink">
              <span className="min-w-0 flex-1">{problem.message}{problem.conflict ? ' Copy your version, then load the latest so nothing is overwritten.' : ''}</span>
              {problem.conflict && <>
                <CopyButton getText={() => draft} label="Copy my version" />
                <button type="button" className={appButton('secondary', 'sm')} onClick={() => { setEditing(false); setProblem(null); onReload(); }}>Load the latest</button>
              </>}
            </div>
          )}
          <footer className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-ev-line pt-3">
            <p className="text-xs text-ev-ink-2">
              Plain text. <code className="font-mono"># Heading</code>, <code className="font-mono">- list</code>, <code className="font-mono">- [ ] task</code> and <code className="font-mono">**bold**</code> are laid out when you read it.
            </p>
            <div className="flex items-center gap-2">
              {confirmDiscard ? <>
                <span className="text-xs text-ev-ink-2">Discard your changes?</span>
                <button type="button" className={appButton('ghost', 'sm')} onClick={() => { setConfirmDiscard(false); field.current?.focus(); }}>Keep editing</button>
                <button type="button" className={appButton('danger', 'sm')} onClick={cancel}>Discard</button>
              </> : <>
                <button type="button" className={appButton('ghost', 'sm')} disabled={busy} onClick={cancel}>Cancel</button>
                <button type="button" className={appButton('primary', 'sm')} disabled={busy || !draft.trim() || !dirty} onClick={() => void save()}>
                  {busy ? 'Saving…' : 'Save'} <kbd className="font-sans text-[11px] opacity-70">⌘↵</kbd>
                </button>
              </>}
            </div>
          </footer>
        </div>
      ) : (
        <div className="px-4 py-4">
          <NoteMarkdown text={text} />
        </div>
      )}
    </section>
  );
}
