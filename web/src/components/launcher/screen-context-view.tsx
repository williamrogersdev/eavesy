'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronLeft, ClipboardPaste, Copy, Globe, Monitor, Save, ShieldAlert } from 'lucide-react';
import {
  copyText,
  errMsg,
  pasteToFrontmost,
  saveScreenContext,
  type SavedScreenContext,
  type ScreenContextDraft,
} from '@/lib/desktop/bridge';
import { Button, Switch } from './ui';

export function ScreenContextView({
  draft,
  signedIn,
  onSaved,
  shown,
  onBack,
  onDiscard,
  onWrote,
}: {
  draft: ScreenContextDraft;
  signedIn: boolean | undefined;
  onSaved: (saved: SavedScreenContext, mode: 'copied' | 'pasted' | 'saved') => void;
  /** On screen. It stays mounted while the person is elsewhere, so what they wrote waits for them. */
  shown: boolean;
  /** Back to the library, keeping the draft. */
  onBack: () => void;
  /** Throws the draft away. */
  onDiscard: () => void;
  /** Whether there are words on it that leaving must keep. */
  onWrote: (wrote: boolean) => void;
}) {
  const noteId = useId();
  const [note, setNote] = useState(draft.voice_note ?? '');
  const [included, setIncluded] = useState<number[]>([]);
  const references = draft.references ?? [];
  const [includeScreenshot, setIncludeScreenshot] = useState(Boolean(draft.screenshot_path) && !draft.redacted);
  const [includeSelection, setIncludeSelection] = useState(Boolean(draft.selected_text?.trim()) && !draft.redacted);
  const [includeAxText, setIncludeAxText] = useState(false);
  const [syncToCloud, setSyncToCloud] = useState(false);
  const [saving, setSaving] = useState<'copied' | 'pasted' | 'saved' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const savedRef = useRef<SavedScreenContext | null>(null);

  useEffect(() => {
    savedRef.current = null;
  }, [draft.id]);
  useEffect(() => { if (shown) noteRef.current?.focus(); }, [draft.id, shown]);

  // Esc drops a capture nothing was written on. With words on it, it only steps back: they wait.
  const wrote = note !== (draft.voice_note ?? '');
  const tellWrote = useRef(onWrote);
  tellWrote.current = onWrote;
  useEffect(() => { tellWrote.current(wrote); }, [wrote]);
  const leave = useRef(onBack);
  leave.current = wrote ? onBack : onDiscard;
  useEffect(() => {
    if (!shown || saving) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      e.preventDefault();
      leave.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [shown, saving]);

  async function submit(mode: 'copied' | 'pasted' | 'saved') {
    if (saving) return;
    setSaving(mode);
    setError(null);
    try {
      let saved = savedRef.current;
      if (!saved) {
        saved = await saveScreenContext({
          id: draft.id,
          captured_at_ms: draft.captured_at_ms,
          app_name: draft.app_name,
          bundle_id: draft.bundle_id,
          window_title: draft.window_title,
          url: draft.url,
          selected_text: draft.selected_text,
          ax_text: draft.ax_text,
          user_note: [note.trim(), ...references.flatMap((ref, i) => {
            if (!included.includes(i)) return [];
            const content = [ref.title, new Date(ref.date).toISOString(), ref.excerpt,
              syncToCloud && signedIn ? null : ref.screenshot].filter(Boolean).join('\n');
            const fence = String.fromCharCode(96).repeat(1 + Math.max(2,
              ...(content.match(/\x60+/g) ?? []).map(run => run.length)));
            return ['### Reference material\n' + fence + '\n' + content + '\n' + fence];
          })].filter(Boolean).join('\n\n') || null,
          screenshot_path: draft.screenshot_path,
          width: draft.width,
          height: draft.height,
          include_screenshot: includeScreenshot,
          include_selection: includeSelection,
          include_ax_text: includeAxText,
          sync_to_cloud: syncToCloud && signedIn === true,
        });
        savedRef.current = saved;
      }
      try {
        if (mode === 'copied') {
          await copyText(saved.context_md);
        } else if (mode === 'pasted') {
          await pasteToFrontmost(saved.context_md, false);
        }
      } catch (followUpErr) {
        onSaved(saved, 'saved');
        setError(errMsg(followUpErr, 'Saved locally, but clipboard handoff failed'));
        setSaving(null);
        return;
      }
      onSaved(saved, mode);
    } catch (err) {
      setError(errMsg(err, savedRef.current ? 'Clipboard handoff failed' : 'Couldn’t save screen context'));
      setSaving(null);
    }
  }

  return (
    <section
      className="ev-context"
      aria-label="Screen context"
      hidden={!shown}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          void submit('copied');
        }
      }}
    >
    <div className="ev-eavesy-head">
      <Button variant="ghost" size="sm" icon={ChevronLeft} className="ev-eavesy-back" title="Back to your library. This capture waits there." onClick={onBack}>
        Library
      </Button>
      <h2 className="ev-context-title">Screen context</h2>
      <Button variant="quiet" size="sm" title={wrote ? 'Throw this capture and your note away' : 'Throw this capture away (esc)'} onClick={onDiscard} disabled={!!saving}>Discard</Button>
    </div>
    <div
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4 pt-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground">
              <Monitor size={12} aria-hidden />
              {draft.app_name || 'Focused app'}
            </span>
            {draft.redacted && (
              <span className="ev-context-warn inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium">
                <ShieldAlert size={12} aria-hidden />
                Sensitive content redacted
              </span>
            )}
          </div>
          {draft.window_title && (
            <p className="mt-1 truncate text-xs font-medium text-foreground">{draft.window_title}</p>
          )}
          {draft.url && (
            <p className="mt-0.5 flex items-center gap-1 truncate text-xs text-muted-foreground">
              <Globe size={11} className="shrink-0" aria-hidden />
              <span className="truncate">{draft.url}</span>
            </p>
          )}
        </div>
      </div>

      {draft.voice_only && draft.voice_mode === 'showAndTell' && (
        <p role="status" className="ev-set-hint">No window captured. Check the focused app and Screen Recording permission.</p>
      )}
      {!draft.voice_only && (!draft.permissions.screen || !draft.permissions.accessibility) && (
        <div className="ev-context-warn rounded-lg px-3 py-2 text-xs">
          {!draft.permissions.screen && !draft.permissions.accessibility
            ? 'Grant Screen Recording & Accessibility in macOS Privacy settings to include window screenshots and UI text.'
            : !draft.permissions.screen
              ? 'Screen Recording permission is off: saving text context without the window screenshot.'
              : 'Accessibility permission is off: saving window screenshot & title without selected or UI text.'}
        </div>
      )}

      {draft.screenshot_data_url && includeScreenshot && (
        <div className="shrink-0 overflow-hidden rounded-lg border border-border bg-black/80">
          <img
            src={draft.screenshot_data_url}
            alt={draft.window_title || draft.app_name}
            className="max-h-36 w-full object-contain"
          />
        </div>
      )}

      <div>
        <label htmlFor={noteId} className="sr-only">
          Note or instruction for AI agent
        </label>
        <textarea
          id={noteId}
          ref={noteRef}
          rows={draft.voice_note ? 5 : 2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Add a note or question for your AI agent (optional)…"
          className="w-full resize-none rounded-lg border border-border bg-background/80 px-3 py-2 text-[13px] leading-5 text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        />
      </div>

      <div className="flex shrink-0 flex-col divide-y divide-border/60 rounded-lg border border-border bg-muted/20 px-3 py-1">
        {draft.voice_note && <p className="ev-set-hint">
          {references.length ? 'Choose any local references to include. Only checked items are added.' : 'No matching local references found.'}
        </p>}
        {references.map((ref, i) => <Switch key={i} checked={included.includes(i)} disabled={!!saving}
          label={ref.title + ' · ' + new Date(ref.date).toLocaleDateString()}
          hint={[ref.excerpt, ref.screenshot].filter(Boolean).join(' · ')}
          onCheckedChange={checked => setIncluded(prev => checked ? [...prev, i] : prev.filter(item => item !== i))} />)}
        {draft.screenshot_path && (
          <Switch
            checked={includeScreenshot}
            onCheckedChange={setIncludeScreenshot}
            label="Window screenshot"
            hint={draft.width && draft.height ? `${draft.width}×${draft.height} JPEG` : 'Focused window image'}
            disabled={!!saving}
          />
        )}
        {draft.selected_text?.trim() && (
          <Switch
            checked={includeSelection}
            onCheckedChange={setIncludeSelection}
            label="Selected text"
            hint={`“${draft.selected_text.trim().slice(0, 72)}${draft.selected_text.trim().length > 72 ? '…' : ''}”`}
            disabled={!!saving}
          />
        )}
        {draft.ax_text?.trim() && (
          <Switch
            checked={includeAxText}
            onCheckedChange={setIncludeAxText}
            label="Visible window text"
            hint={`${draft.ax_text.trim().length.toLocaleString()} characters via Accessibility`}
            disabled={!!saving}
          />
        )}
        <Switch
          checked={syncToCloud && signedIn === true}
          onCheckedChange={setSyncToCloud}
          label="Sync to eavesy.com for your agents"
          hint={signedIn === true ? draft.voice_note ? 'Upload this capture and checked excerpts to your account. Local reference image paths are omitted.' : 'Opt in to upload and make this capture searchable via MCP (redaction is best-effort for known password managers and private windows)' : signedIn === false ? 'Sign in to sync captures to MCP agents' : 'Checking account sign-in…'}
          disabled={!!saving || signedIn !== true}
        />
      </div>

      {error && (
        <p role="alert" className="ev-context-error text-xs">
          {error}
        </p>
      )}
    </div>
      <div className="ev-context-foot">
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            icon={saving === 'saved' ? Check : Save}
            loading={saving === 'saved'}
            disabled={!!saving}
            onClick={() => void submit('saved')}
          >
            Save
          </Button>
          <Button
            variant="outline"
            size="sm"
            icon={ClipboardPaste}
            loading={saving === 'pasted'}
            disabled={!!saving}
            onClick={() => void submit('pasted')}
          >
            Save and paste
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={Copy}
            kbd="⌘↩"
            loading={saving === 'copied'}
            disabled={!!saving}
            onClick={() => void submit('copied')}
          >
            Copy for agent
          </Button>
        </div>
      </div>
    </section>
  );
}
