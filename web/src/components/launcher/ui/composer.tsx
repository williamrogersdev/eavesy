import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { ArrowUp, MessageCircleQuestion, Paperclip, Plus, StickyNote, X } from 'lucide-react';
import { Button } from './button';
import { IconButton } from './icon-button';
import { Mascot } from './mascot';

export type ComposerHandle = {
  focus: () => void;
  /** Routes pasted or dropped text into the draft (long text collapses). */
  insertText: (text: string) => void;
  /** One-shot "Saved" confirmation after something lands via drop or paste. */
  confirm: () => void;
};

export type ComposerProps = {
  onSaveNote: (text: string) => void | Promise<void>;
  /** A save failed. The draft is kept so nothing typed is lost. */
  onSaveError?: (error: unknown) => void;
  /** Files pasted into the field (or picked, when there is no `onPick`). Native drag-drop paths are handled by the panel. */
  onFiles: (files: File[]) => void;
  /** Opens a native file picker instead of the browser one (the desktop app needs real paths). */
  onPick?: () => void;
  active?: boolean;
  placeholder?: string;
  maxLines?: number;
  /** Set by a panel-level drag listener while a file hovers the panel. */
  dragActive?: boolean;
  /** Called when Esc is pressed on an empty composer (the panel decides what that means). */
  onEscapeEmpty?: () => void;
  /**
   * Makes this the ask bar: what's written can also go to Eavesy. Return goes
   * where `enterGoes` says and ⌘Return the other way; both buttons name where.
   * Rejects when the message wasn't taken (the draft comes back).
   */
  onAsk?: (text: string) => Promise<void>;
  /** In the conversation: Return always asks (⌘Return still saves a note). */
  askAlways?: boolean;
  /** Eavesy can't take a message right now; the reason is the Ask button's tooltip. */
  askBlocked?: string;
  /** A row inside the bar above the field: attached captures, or the peek at the conversation. */
  top?: ReactNode;
  /** Extra controls at the end while the field is empty (the mic); typed words get the send buttons instead. */
  tools?: ReactNode;
  /** Rich bottom toolbar row shown under the input (e.g. model and thinking selectors). */
  footer?: ReactNode;
};

/** Where Return sends what's in the ask bar. Pasted text saves (it may be anything on your clipboard); typed text asks. */
export function enterGoes({ pastedIn, askAlways }: { pastedIn: boolean; askAlways: boolean }): 'ask' | 'save' {
  if (askAlways) return 'ask';
  return pastedIn ? 'save' : 'ask';
}

const LINE = 20;
/** Pasted text longer than this is shown by its first lines instead of filling the field. */
const COLLAPSE_CHARS = 280;
const COLLAPSE_LINES = 6;

export function shouldCollapse(text: string): boolean {
  return text.length > COLLAPSE_CHARS || text.split('\n').length > COLLAPSE_LINES;
}

/** Enough of a paste to fill the lines the bar shows of it. */
const PASTE_PREVIEW_CHARS = 400;

/** How much was pasted: "24 lines · 1,302 characters". */
export function pasteSize(text: string): string {
  const lines = text.split('\n').length;
  return `${lines} ${lines === 1 ? 'line' : 'lines'} · ${text.length.toLocaleString()} ${text.length === 1 ? 'character' : 'characters'}`;
}

export function noteText(draft: string, pasted: string | null): string {
  return [draft.trim(), pasted?.trim() ?? ''].filter(Boolean).join('\n\n');
}

/**
 * The draft after `saved` was stored: empty if nothing changed, only what was
 * typed after it if the user kept typing, and untouched if they edited the
 * saved text itself (their change wins over clearing it).
 */
export function draftAfterSave(current: string, saved: string): string {
  if (current === saved) return '';
  if (current.startsWith(saved)) return current.slice(saved.length).trimStart();
  return current;
}

/**
 * The one obvious place to put things in (DESIGN.md §5): typed notes, paste,
 * file picker and drop target. Pinned to the bottom; grows upward over the
 * list and never reflows it.
 */
export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  {
    onSaveNote,
    onSaveError,
    onFiles,
    onPick,
    active = true,
    placeholder = 'Paste, drop a file, or jot a note…',
    maxLines = 4,
    dragActive = false,
    onEscapeEmpty,
    onAsk,
    askAlways = false,
    askBlocked,
    top,
    tools,
    footer,
  },
  ref,
) {
  const [draft, setDraft] = useState('');
  const [pasted, setPasted] = useState<string | null>(null);
  // Some of the draft came from the clipboard: Return saves it rather than sending it to Eavesy.
  const [pastedIn, setPastedIn] = useState(false);
  useEffect(() => {
    if (!draft && pasted === null) setPastedIn(false);
  }, [draft, pasted]);
  const [saved, setSaved] = useState(false);
  const [hoverAdd, setHoverAdd] = useState(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const savedTimer = useRef<number | undefined>(undefined);

  const confirm = useCallback(() => {
    setSaved(true);
    window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => setSaved(false), 1400);
  }, []);
  useEffect(() => () => window.clearTimeout(savedTimer.current), []);

  const insertText = useCallback((text: string) => {
    setPastedIn(true);
    if (shouldCollapse(text)) {
      setPasted((prev) => (prev ? `${prev}\n\n${text}` : text));
    } else {
      const el = fieldRef.current;
      if (el && document.activeElement === el) {
        const { selectionStart: a, selectionEnd: b } = el;
        setDraft((d) => d.slice(0, a) + text + d.slice(b));
      } else {
        setDraft((d) => (d ? `${d}${d.endsWith('\n') ? '' : ' '}${text}` : text));
      }
    }
    requestAnimationFrame(() => fieldRef.current?.focus({ preventScroll: true }));
  }, []);

  useImperativeHandle(ref, () => ({
    focus: () => fieldRef.current?.focus({ preventScroll: true }),
    insertText,
    confirm,
  }), [insertText, confirm]);

  // Grow upward to maxLines, then scroll inside.
  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (!el || !active) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxLines * LINE + 8)}px`;
  }, [active, draft, maxLines]);

  const text = noteText(draft, pasted);
  const multiline = draft.includes('\n') || pasted !== null;

  const saving = useRef(false);
  const save = useCallback(async () => {
    if (!text || saving.current) return;
    saving.current = true;
    const savedDraft = draft;
    const savedPasted = pasted;
    try {
      await onSaveNote(text);
    } catch (error) {
      onSaveError?.(error);
      return;
    } finally {
      saving.current = false;
    }
    // Keep anything typed or pasted while the save was in flight.
    setDraft((current) => draftAfterSave(current, savedDraft));
    setPasted((current) => current === savedPasted ? null : current);
    confirm();
  }, [text, draft, pasted, onSaveNote, onSaveError, confirm]);

  // Sending clears the bar at once (the answer takes a while); a refusal puts the words back.
  const ask = useCallback(() => {
    if (!onAsk || !text || askBlocked) return;
    const sentDraft = draft;
    const sentPasted = pasted;
    const sentPastedIn = pastedIn;
    setDraft('');
    setPasted(null);
    onAsk(text).catch(() => {
      // Put the words back ahead of anything typed meanwhile, and keep how Return routes them.
      setDraft((current) => (current && sentDraft ? `${sentDraft}\n${current}` : current || sentDraft));
      setPasted((current) => current ?? sentPasted);
      if (sentPastedIn) setPastedIn(true);
    });
  }, [onAsk, text, askBlocked, draft, pasted, pastedIn]);

  const goes = onAsk ? enterGoes({ pastedIn: pastedIn || pasted !== null, askAlways }) : 'save';
  const onEnter = goes === 'ask' ? ask : () => void save();
  const onOther = goes === 'ask' ? () => void save() : ask;

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (onAsk && e.key === 'Enter' && !e.shiftKey) {
      // The ask bar: Return goes where the main button says, ⌘Return the other way.
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) onOther();
      else onEnter();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void save();
    } else if (e.key === 'Enter' && !e.shiftKey && !multiline) {
      e.preventDefault();
      void save();
    } else if (e.key === 'Escape') {
      if (draft || pasted) {
        // Steps out of the field and keeps the words: nothing written is lost to a key.
        e.preventDefault();
        e.stopPropagation();
        fieldRef.current?.blur();
      } else {
        fieldRef.current?.blur();
        onEscapeEmpty?.();
      }
    }
    // Keep panel-level shortcuts (/, N, arrows) from firing while typing; ⌘ chords (⌘J, ⌘,) still reach the panel.
    if (e.key !== 'Escape' && !e.metaKey && !e.ctrlKey) e.stopPropagation();
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length) {
      e.preventDefault();
      onFiles(files);
      return;
    }
    const pastedText = e.clipboardData.getData('text/plain');
    if (pastedText) setPastedIn(true);
    if (pastedText && shouldCollapse(pastedText)) {
      e.preventDefault();
      insertText(pastedText);
    }
  };

  const pastedSize = pasted ? pasteSize(pasted) : '';

  const addButton = saved ? (
    <span className="ev-ib" aria-hidden><Mascot state="happy" size={20} /></span>
  ) : (
    <IconButton
      className="ev-composer-add"
      label="Add a file"
      icon={hoverAdd ? Paperclip : Plus}
      onMouseEnter={() => setHoverAdd(true)}
      onMouseLeave={() => setHoverAdd(false)}
      onClick={() => (onPick ? onPick() : fileRef.current?.click())}
    />
  );

  const fileInput = (
    <input
      ref={fileRef}
      type="file"
      multiple
      hidden
      tabIndex={-1}
      onChange={(e) => {
        const files = Array.from(e.target.files ?? []);
        e.target.value = '';
        if (files.length) onFiles(files);
      }}
    />
  );

  const fieldArea = (
    <div className="ev-composer-main">
      {pasted && (
        <div className="ev-composer-pasted">
          <button
            type="button"
            className="ev-composer-pasted-open"
            title="Edit the pasted text"
            aria-label={`Edit the pasted text, ${pastedSize}`}
            onClick={() => {
              setDraft((d) => noteText(d, pasted));
              setPasted(null);
              requestAnimationFrame(() => fieldRef.current?.focus());
            }}
          >
            <span className="ev-composer-pasted-words" dir="auto">{pasted.trim().slice(0, PASTE_PREVIEW_CHARS)}</span>
            <span className="ev-composer-pasted-size">{pastedSize} · <span className="ev-composer-pasted-edit">Edit</span></span>
          </button>
          <IconButton size={24} label="Remove pasted text" icon={X} onClick={() => { setPasted(null); fieldRef.current?.focus({ preventScroll: true }); }} />
        </div>
      )}
      <textarea
        ref={fieldRef}
        rows={1}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        placeholder={saved ? 'Saved' : pasted ? (onAsk ? 'Add a line, or ask about it' : 'Add a line, or press ⌘↩ to save') : placeholder}
        aria-label={onAsk ? 'Ask Eavesy' : 'New note, or paste or drop a file'}
        aria-multiline="true"
        className="ev-composer-field"
        spellCheck
      />
    </div>
  );

  const endControls = (
    <div className="ev-composer-end">
      {(!text || !!footer) && tools}
      {text && onAsk ? (
        <>
          <Button
            size="sm"
            variant="quiet"
            className="ev-composer-alt"
            icon={goes === 'ask' ? StickyNote : MessageCircleQuestion}
            aria-label={goes === 'ask' ? 'Save note' : 'Ask'}
            disabled={goes === 'save' && !!askBlocked}
            title={goes === 'ask' ? 'Save as a note (⌘↩)' : askBlocked ?? 'Ask Eavesy about it (⌘↩)'}
            onClick={onOther}
          >
            <span className="ev-composer-alt-label">{goes === 'ask' ? 'Save note' : 'Ask'}</span>
          </Button>
          {footer && goes === 'ask' ? (
            <button
              type="button"
              className="ev-send-btn"
              disabled={!!askBlocked}
              aria-label="Send to Eavesy"
              title={askBlocked ?? 'Ask Eavesy (↩)'}
              onClick={onEnter}
            >
              <ArrowUp size={15} strokeWidth={2.3} aria-hidden="true" />
            </button>
          ) : (
            <Button size="sm" variant="primary" disabled={goes === 'ask' && !!askBlocked} title={goes === 'ask' ? askBlocked ?? 'Ask Eavesy (↩)' : 'Save as a note (↩)'} onClick={onEnter}>
              {goes === 'ask' ? 'Ask' : 'Save note'}
            </Button>
          )}
        </>
      ) : !onAsk ? (
        <Button size="sm" variant="primary" disabled={!text} onClick={() => void save()} title={multiline ? 'Save (⌘↩)' : 'Save (↩)'}>
          Save note
        </Button>
      ) : footer ? (
        <button
          type="button"
          className="ev-send-btn"
          disabled
          aria-label="Send to Eavesy"
          title={askBlocked ?? 'Type a message to ask Eavesy'}
        >
          <ArrowUp size={15} strokeWidth={2.3} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );

  return (
    <div className="ev-composer-dock" data-drag={dragActive || undefined}>
      <div className="ev-composer" data-drag={dragActive} data-multiline={multiline} data-rich={footer ? 'true' : undefined}>
        {top && <div className="ev-composer-top">{top}</div>}
        {fileInput}
        {footer ? (
          <>
            {fieldArea}
            <div className="ev-composer-bar">
              <div className="ev-composer-bar-left">
                {addButton}
                {footer}
              </div>
              {endControls}
            </div>
          </>
        ) : (
          <>
            {addButton}
            {fieldArea}
            {endControls}
          </>
        )}
        <div className="ev-composer-drop" aria-hidden={!dragActive}>
          <Mascot state="listening" size={28} />
          Drop images or files to save
        </div>
      </div>
      <span className="sr-only" aria-live="polite">{dragActive ? 'Drop images or files to save' : ''}</span>
    </div>
  );
});
