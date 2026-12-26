import { useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import {
  type VoicePrompt, checkAllHotkeys, shortcutErrors, captureScreenshot, checkPermissions, copyText, dictationDraft, errMsg, exportActivity, findClips,
  getAccountInfo, getAppInfo, getSettings, getSyncStatus, hideSpotlight, openSettingsWindow,
  pasteToFrontmost, readClip, saveNote, showCapture, showLauncher, startAudioCapture, startScreenCapture,
} from '@/lib/desktop/bridge';
import { loadRecordingDetails, loadRecordingPage } from '@/lib/launcher/data';
import type { Recording } from '@/lib/launcher/types';
import { kindLabel } from './history-model';
import { activities, compose, newest, template, type Activity } from './activity-model';
import { Menu } from './ui';
import { AS_TYPED } from '@/lib/as-typed';

const chip = 'rounded-lg px-3 py-1.5 text-[13px] hover:bg-[var(--sp-row-hover)] aria-pressed:bg-[var(--sp-row-active)] disabled:opacity-50';
const field = 'w-full rounded-lg border border-[var(--sp-border)] bg-[var(--sp-chip-bg)] px-3 py-2 text-sm';
const seen = 'ev-activities-seen';
const saved = 'ev-local-template';
const codex = 'Turn the screenshot text and voice notes into a clear prompt for Codex. Include constraints and a way to verify the result.';
const meeting = 'Summarize decisions, open questions and next steps. Name owners and due dates only when stated. Draft a short follow-up.';
const count = (text: string) => Array.from(text).length;

const names: Record<Activity, string> = {
  Capture: 'Capture', Find: 'Find a capture or clip', Ask: 'Prepare a request', Act: 'Rework some text', 'What’s new': 'What’s new', Setup: 'Setup and diagnostics',
};

/** The search window's other tools, in one menu so the bar stays a bar. */
export function ActivityMenu({ choose }: { choose: (next: Activity) => void }) {
  const [version, setVersion] = useState('');
  useEffect(() => {
    void getAppInfo().then(info => { if (info && localStorage.getItem(seen) !== info.version) setVersion(info.version); }).catch(() => {});
  }, []);
  const pick = (name: Activity) => () => {
    if (name === 'What’s new' && version) {
      localStorage.setItem(seen, version);
      setVersion('');
    }
    choose(name);
  };
  return <Menu align="start" contentClassName="sp-menu"
    trigger={<button type="button" className={chip + ' flex h-7 items-center gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground'}>More{version && <span className="h-1.5 w-1.5 rounded-full bg-[var(--ev-ink)]" role="img" aria-label="There’s something new" />}</button>}
    items={[
      ...activities.map(name => ({ label: names[name], onSelect: pick(name) })),
      'separator',
      ...(['What’s new', 'Setup'] as const).map(name => ({ label: names[name], onSelect: pick(name) })),
    ]} />;
}

/** The way back to the search from one of its tools. */
export function ActivityHead({ activity, back }: { activity: Activity; back: () => void }) {
  return <header data-tauri-drag-region className="flex h-[58px] shrink-0 items-center gap-2 border-b border-[var(--sp-border-subtle)] px-3">
    <button type="button" className="sp-icon" aria-label="Back to search" title="Back to search (esc)" onClick={back}><ArrowLeft size={18}/></button>
    <h1 data-tauri-drag-region className="text-[17px] font-semibold tracking-[-0.01em]">{names[activity]}</h1>
  </header>;
}

async function words(rec: Recording) {
  const detail = await loadRecordingDetails(rec);
  const text = detail.transcript || await dictationDraft(rec.id) || detail.summary;
  if (!text?.trim()) throw new Error('No transcript or draft yet. Check capture history.');
  return text;
}

type Result = { id: string; startedAt: number; title: string; label: string; read: () => Promise<string> };

async function find(query: string): Promise<Result[]> {
  const [clips, captures] = await Promise.all([findClips(query), loadRecordingPage(0, query, 'all')]);
  return newest([
    ...clips.map(clip => ({ id: 'clip-' + clip.id, startedAt: clip.lastMs, title: clip.title,
      label: 'Local clipboard' + (clip.kind === 'image' ? ' · Extract text' : ''), read: () => readClip(clip) })),
    ...captures.items.map(rec => ({ id: rec.id, startedAt: rec.startedAt, title: rec.title,
      label: kindLabel(rec) + (rec.device ? ' · ' + rec.device : ''), read: () => words(rec) })),
  ], 50);
}

async function prepare(kind: 'codex' | 'meeting' | 'device', draft: string, exclude?: string) {
  const page = await loadRecordingPage(0, '', kind === 'codex' ? 'voice' : kind === 'meeting' ? 'meetings' : 'all', undefined, 100);
  const rows = newest(page.items.filter(rec => rec.id !== exclude).filter(rec => kind !== 'device' || rec.device), kind === 'codex' ? 3 : 1);
  if (!rows.length) throw new Error(kind === 'device' ? 'No synced captures from another device among the latest 100.' : 'No matching capture yet.');
  const results = await Promise.allSettled(rows.map(async row => {
    const text = await words(row);
    if (kind === 'meeting' && count(text) > 3600 && row.summary) return 'Meeting summary\n' + row.summary;
    return text;
  }));
  const excerpts = results.map((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    if (kind !== 'codex') throw result.reason;
    return '[Voice note ' + (index + 1) + ' unavailable]';
  });
  if (kind === 'device') return excerpts[0];
  if (kind === 'codex') {
    const image = (await findClips('show me images'))[0];
    if (!image) throw new Error('Copy an image first. Ask uses the text recognized on this device.');
    excerpts.unshift('Copied image text\n' + await readClip(image));
  }
  const task = draft.trim() || (kind === 'codex' ? codex : meeting);
  const combined = compose(task, excerpts);
  if (count(combined) <= 4000 || count(task) > 3000) return combined;
  const limit = Math.floor((3800 - count(task)) / excerpts.length);
  return compose(task, excerpts.map(text => count(text) > limit
    ? Array.from(text).slice(0, limit).join('') + '… [excerpt]' : text));
}

export function ActivityPanel({ activity, initial, draft, setDraft: updateDraft, voicePrompt, back, ask }: { ask: (text: string) => boolean; voicePrompt?: VoicePrompt; activity: Activity; initial: string; draft: string; setDraft: React.Dispatch<React.SetStateAction<string>>; back: () => void }) {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const setDraft: typeof updateDraft = value => { if (mounted.current) updateDraft(value); };
  const [previous, setPrevious] = useState<string | null>(null);
  const replaceDraft = (text: string) => {
    if (draft && draft !== text) setPrevious(draft);
    setDraft(text);
  };
  const [preview, setPreview] = useState(false);
  const [query, setQuery] = useState(activity === 'Find' ? initial : '');
  const [items, setItems] = useState<Result[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [details, setDetails] = useState<string[]>([]);
  const [snippet, setSnippet] = useState(() => localStorage.getItem(saved) ?? '');
  const first = useRef<HTMLDivElement>(null);
  const [awaitingSources, setAwaitingSources] = useState(!!voicePrompt);
  useEffect(() => {
    if (activity === 'Find' && !busy) first.current?.querySelector(preview ? 'textarea' : 'input')?.focus();
  }, [activity, busy, preview]);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => { first.current?.querySelector<HTMLElement>('input,textarea,button')?.focus(); }, []);
  useEffect(() => {
    if (activity !== 'Find') return;
    let live = true;
    setItems(null);
    const timer = window.setTimeout(() => {
      void find(query).then(results => { if (live) setItems(results); })
        .catch(() => { if (live) { setItems([]); setNote('Search unavailable. Try again or open history.'); } });
    }, 110);
    return () => { live = false; window.clearTimeout(timer); };
  }, [activity, query]);
  useEffect(() => {
    if (activity !== 'Setup' && activity !== 'What’s new') return;
    let live = true;
    void (async () => {
      const info = await getAppInfo();
      if (activity === 'What’s new') {
        if (live) setDetails(['Eavesy ' + (info?.version ?? ''), 'Test shortcuts and set per-app overrides in Settings.',
          'Recover missed dictations in voice notes. Review local spelling suggestions in Dictation.',
          'Use Shift-Return to combine clipboard items. Find links by app or date.',
          'Try Ask to review a prompt built from a copied image and three voice notes.',
          ...(info?.update.state === 'available' && info.update.notes ? [info.update.notes] : [])]);
        return;
      }
      const [permissions, account, sync, settings, page, conflicts, failures] = await Promise.all([
        checkPermissions({ prompt: false }), getAccountInfo(), getSyncStatus(), getSettings(), loadRecordingPage(), checkAllHotkeys(), shortcutErrors(),
      ]);
      if (live) setDetails([
        'Setup and diagnostics · ' + (info?.version ?? 'Eavesy'),
        permissions?.mic ? '✓ Microphone allowed' : 'Check Microphone in Permissions to record.',
        permissions?.accessibility ? '✓ Pasting allowed' : 'Eavesy can’t paste for you yet: allow it in Settings, Permissions.',
        permissions?.speech ? '✓ Speech recognition allowed' : 'Check Speech Recognition for live captions on Mac.',
        Object.keys(failures).length ? 'Shortcut registration failed for ' + Object.keys(failures).join(', ') + '. Open Test shortcuts.'
          : Object.values(conflicts).some(Boolean) ? 'Check possible shortcut conflicts in Settings.' : '✓ No known shortcut conflicts',
        page.counts.voice ? '✓ First voice capture saved' : 'Try Capture → Voice note, then stop and open Find.',
        account && sync && !sync.signedOut ? 'Account connected · Check history for individual sync status.' : 'Check Account to enable or resume device sync.',
        settings?.clipboard_history === false ? 'Clipboard history off' : settings ? 'Clipboard history local · 90 days' : 'Clipboard status unavailable',
      ]);
    })().catch(() => { if (live) setDetails(['Couldn’t load status. Check Settings or try again.']); });
    return () => { live = false; };
  }, [activity, refresh]);

  // The note just saved, kept on screen until the next one is started.
  const [savedNote, setSavedNote] = useState<{ text: string; id: string } | null>(null);

  function run(action: () => unknown, success = '') {
    if (busy) return;
    setBusy(true);
    setNote('');
    void Promise.resolve().then(action).then(() => setNote(success))
      .catch(error => setNote(errMsg(error, 'Couldn’t complete that action.')))
      .finally(() => setBusy(false));
  }
  function leave(action: () => Promise<unknown>) {
    run(async () => { await hideSpotlight(); await action(); });
  }
  const button = (title: string, action: () => void, disabled = false) =>
    <button type="button" className={chip} disabled={busy || disabled} onClick={action}>{title}</button>;
  const empty = !draft.trim();
  const review = async (kind: 'codex' | 'meeting' | 'device' | 'clipboard') => {
    if (kind === 'clipboard') {
      const clip = (await findClips(''))[0];
      if (!clip) throw new Error('Copy something first.');
      const content = await readClip(clip);
      setDraft(text => text + (text ? '\n\n' : '') + content);
      return;
    }
    replaceDraft(await prepare(kind, draft, voicePrompt?.exclude));
    setAwaitingSources(false);
  };

  return <div className="ev-activity min-h-0 flex-1 overflow-y-auto p-4" ref={first} onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    if (activity === 'Find' && !preview && !busy) {
      const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-find-row]'));
      const index = rows.findIndex(button => button === event.target);
      if (event.target instanceof HTMLInputElement && event.key === 'Enter') {
        event.preventDefault();
        rows[0]?.click();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (event.key === 'ArrowUp' && index <= 0) event.currentTarget.querySelector('input')?.focus();
        else rows[Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))]?.focus();
      }
    }
    if (event.key === 'Escape') { event.preventDefault(); back(); }
  }}>
    {activity === 'Capture' && <>
      <div className="mb-4 flex gap-2">
        {button('Dictate', () => leave(() => startAudioCapture('mic', undefined, true)))}
        {button('Voice note', () => leave(() => startAudioCapture('mic')))}
        {button('Meeting', () => leave(() => startAudioCapture('mixed')))}
        {button('Screenshot', () => leave(captureScreenshot))}
        {button('Record screen', () => leave(() => startScreenCapture(true)))}
      </div>
      <label>Quick note<textarea className={field + ' mt-2'} disabled={busy} rows={5} value={draft} onChange={e => setDraft(e.target.value)} /></label>
      {button('Save note', () => run(async () => { const id = await saveNote(draft); setSavedNote({ text: draft, id }); setDraft(''); }), empty)}
      <span className="text-xs text-muted-foreground">Notes follow your account sync settings.</span>
      {savedNote !== null && <div role="status" className="mt-2 flex items-center gap-2 rounded-lg bg-[var(--ev-leaf-soft)] px-3 py-2 text-sm">
        <span className="min-w-0 flex-1"><strong className="block">Note saved</strong><span className="block truncate text-xs text-muted-foreground">{savedNote.text.trim().split('\n')[0]}</span></span>
        {button('Open note', () => leave(() => savedNote.id ? showCapture(savedNote.id) : showLauncher()))}
      </div>}
    </>}
    {activity === 'Find' && <>
      <div className="flex items-center gap-2">
        <input {...AS_TYPED} className={field} aria-label="Find captures and clipboard" placeholder="Search captures and local clipboard" value={query} onChange={e => { setQuery(e.target.value); setPreview(false); }} />
        {button('History', () => leave(showLauncher))}
      </div>
      {!preview && <div className="mt-2 grid">
        {items === null ? 'Searching…' : items.length ? items.map(item => <button className={chip + ' flex items-center justify-between gap-2 text-left'} key={item.id} data-find-row disabled={busy} onClick={() => run(async () => { replaceDraft(await item.read()); setPreview(true); })}>
          <span className="truncate">{item.title}</span><small className="shrink-0">{item.label} · {new Date(item.startedAt).toLocaleDateString()}</small>
        </button>) : 'No matches. Try fewer words or “links from Safari today”.'}
      </div>}
      {preview && button('Back to results', () => setPreview(false))}
    </>}
    {activity === 'Ask' && <div className="mb-2">
      {awaitingSources && <p role="status" className="mb-2 text-xs">Only your request is here. Add the latest copied image’s text and up to three recent voice notes to review them together, or edit the request alone.</p>}
      {button('Add copied image + 3 voice notes', () => run(() => review('codex')))}
      {awaitingSources ? button('Request only', () => setAwaitingSources(false)) : <>
        {button('Meeting follow-up', () => run(() => review('meeting')))}
        {button('Append clipboard', () => run(() => review('clipboard')))}
      </>}
      <p className="my-2 text-xs text-muted-foreground">Review before sending. Uses local image text and available recent notes. Ask sends this message to the cloud.</p>
    </div>}
    {activity === 'Act' && <div className="mb-2">
      {button('Append clipboard', () => run(() => review('clipboard')))}
      {button('Latest from another device', () => run(() => review('device')))}
      {button('Voice snippets', () => leave(() => openSettingsWindow('dictionary')))}
    </div>}
    {(activity === 'Ask' || activity === 'Act' || (activity === 'Find' && preview)) && <>
      <textarea className={field} rows={6} aria-label="Review text" placeholder="Write or paste text here" disabled={busy} value={draft} onChange={e => setDraft(e.target.value)} />
      <div className="flex flex-wrap items-center gap-1">
        {previous !== null && button('Restore draft', () => replaceDraft(previous))}
        {button('Copy', () => run(() => copyText(draft), 'Copied.'), empty)}
        {button('Paste', () => leave(() => pasteToFrontmost(draft, false)), empty)}
        {button('Save note', () => run(() => saveNote(draft), 'Saved. Notes follow account sync settings.'), empty)}
        {button('Send to Ask · cloud', () => run(() => { if (!ask(draft)) throw new Error('Eavesy is still answering. Your text is still here.'); setDraft(''); }), awaitingSources || empty || count(draft) > 4000)}
        <small>{count(draft)} / 4,000 for Ask</small>
      </div>
      {activity !== 'Ask' && <div className="flex flex-wrap gap-1">
        {button('Prepare rewrite', () => setDraft(compose('Rewrite clearly without changing the meaning.', [draft])), empty)}
        {button('Prepare summary', () => setDraft(compose('Summarize the key points.', [draft])), empty)}
        {button('Export Markdown', () => run(() => exportActivity(draft), 'Saved a Markdown file in Downloads.'), empty)}
      </div>}
      {activity === 'Act' && <details className="mt-2"><summary>Reusable template · local</summary>
        <textarea className={field} aria-label="Template" placeholder="Use {{date}} for today and {{text}} for your draft" value={snippet} onChange={e => setSnippet(e.target.value)} />
        {button('Save template', () => run(() => localStorage.setItem(saved, snippet), 'Saved on this device.'))}
        {button('Apply', () => replaceDraft(template(snippet, draft, new Date())), !snippet)}
      </details>}
    </>}
    {(activity === 'Setup' || activity === 'What’s new') && <>
      {details.length ? details.map((line, i) => <p className={i ? 'mb-2 text-sm' : 'mb-3 text-base font-semibold'} key={i}>{line}</p>) : 'Checking…'}
      {button('Permissions', () => leave(() => openSettingsWindow('permissions')))}
      {button('Test shortcuts', () => leave(() => openSettingsWindow('shortcuts')))}
      {button('Account', () => leave(() => openSettingsWindow('account')))}
      {button('Refresh', () => { setDetails([]); setRefresh(n => n + 1); })}
    </>}
    <p className="mt-2 text-xs" role="status">{busy ? 'Working…' : note}</p>
  </div>;
}
