'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, ClipboardPaste, Copy, Globe, Monitor, Save, ShieldAlert, X } from 'lucide-react';
import {
  copyText,
  errMsg,
  pasteToFrontmost,
  saveScreenContext,
  type SavedScreenContext,
  type ScreenContextDraft,
} from '@/lib/desktop/bridge';
import { Button, IconButton, Switch } from './ui';

export function ScreenContextView({
  draft,
  signedIn,
  onSaved,
  onCancel,
}: {
  draft: ScreenContextDraft;
  signedIn: boolean | undefined;
  onSaved: (saved: SavedScreenContext, mode: 'copied' | 'pasted' | 'saved') => void;
  onCancel: () => void;
}) {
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
    noteRef.current?.focus();
  }, [draft.id]);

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
    <div
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4 pt-3"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          void submit('copied');
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground">
              <Monitor size={12} aria-hidden />
              {draft.app_name || 'Focused App'}
            </span>
            {draft.redacted && (
              <span className="inline-flex items-center gap-1 rounded-md bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-300">
                <ShieldAlert size={12} aria-hidden />
                Sensitive content redacted
              </span>
            )}
          </div>
          {draft.window_title && (
            <p className="mt-1 truncate text-xs font-medium text-foreground">{draft.window_title}</p>
          )}
          {draft.url && (
            <p className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-muted-foreground">
              <Globe size={11} className="shrink-0" aria-hidden />
              <span className="truncate">{draft.url}</span>
            </p>
          )}
        </div>
        <IconButton label="Cancel" title="Cancel (Esc)" icon={X} onClick={onCancel} />
      </div>

      {draft.voice_only && draft.voice_mode === 'showAndTell' && (
        <p role="status" className="ev-set-hint">No window captured. Check the focused app and Screen Recording permission.</p>
      )}
      {!draft.voice_only && (!draft.permissions.screen || !draft.permissions.accessibility) && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-200">
          {!draft.permissions.screen && !draft.permissions.accessibility
            ? 'Grant Screen Recording & Accessibility in macOS Privacy settings to include window screenshots and UI text.'
            : !draft.permissions.screen
              ? 'Screen Recording permission is off: saving text context without the window screenshot.'
              : 'Accessibility permission is off: saving window screenshot & title without selected or UI text.'}
        </div>
      )}

      {draft.screenshot_data_url && includeScreenshot && (
        <div className="overflow-hidden rounded-lg border border-border bg-black/80">
          <img
            src={draft.screenshot_data_url}
            alt={draft.window_title || draft.app_name}
            className="max-h-44 w-full object-contain"
          />
        </div>
      )}

      <div>
        <label htmlFor="ev-screen-context-note" className="sr-only">
          Note or instruction for AI agent
        </label>
        <textarea
          id="ev-screen-context-note"
          ref={noteRef}
          rows={draft.voice_note ? 5 : 2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Add a note or question for your AI agent (optional)…"
          className="w-full resize-none rounded-lg border border-border bg-background/80 px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        />
      </div>

      <div className="flex flex-col divide-y divide-border/60 rounded-lg border border-border bg-muted/20 px-3 py-1">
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
          label="Sync to Eavesy Cloud & MCP"
          hint={signedIn === true ? draft.voice_note ? 'Upload this capture and checked excerpts to your account. Local reference image paths are omitted.' : 'Opt in to upload and make this capture searchable via MCP (redaction is best-effort for known password managers and private windows)' : signedIn === false ? 'Sign in to sync captures to MCP agents' : 'Checking account sign-in…'}
          disabled={!!saving || signedIn !== true}
        />
      </div>

      {error && (
        <p role="alert" className="text-xs text-red-500">
          {error}
        </p>
      )}

      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-1">
        <Button variant="quiet" size="sm" kbd="Esc" onClick={onCancel} disabled={!!saving}>
          Cancel
        </Button>
        <div className="flex flex-wrap items-center gap-1.5">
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
            Save &amp; Paste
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
            Copy for Agent
          </Button>
        </div>
      </div>
    </div>
  );
}
