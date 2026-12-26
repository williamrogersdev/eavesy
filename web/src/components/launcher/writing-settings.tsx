import { useEffect, useState } from 'react';
import { changeWriting, errMsg, getSettings, type VoiceMode, type WritingChange, type WritingPreferences, type WritingStyle } from '@/lib/desktop/bridge';
import { Button, Row, Select, Switch } from './ui';
import { AS_TYPED } from '@/lib/as-typed';

const modes: { value: VoiceMode; label: string; hint: string }[] = [
  { value: 'dictate', label: 'Dictate', hint: 'Use your delivery speed, app styles and personal spellings.' },
  { value: 'clean', label: 'Clean', hint: 'Remove fillers and tidy punctuation on this device.' },
  { value: 'prompt', label: 'Prompt', hint: 'Turn sentences into a Markdown task list for your agent.' },
  { value: 'developer', label: 'Developer', hint: 'Keep casing and punctuation as heard. Use local spellings and confirmed dictionary fixes.' },
  { value: 'showAndTell', label: 'Show & Tell', hint: 'Capture the focused window when you stop. Review the screenshot and related history before sharing.' },
  { value: 'recall', label: 'Recall', hint: 'Review matching local captures with your prompt. No screenshot is taken.' },
];

const styles: { value: WritingStyle; label: string }[] = [
  { value: 'natural', label: 'Keep detail' },
  { value: 'concise', label: 'Concise' },
  { value: 'friendly', label: 'Friendly' },
  { value: 'professional', label: 'Professional' },
  { value: 'verbatim', label: 'Light cleanup' },
  { value: 'technical', label: 'Technical · local cleanup' },
];

const suggestions: Record<string, WritingStyle> = {
  ChatGPT: 'natural', Slack: 'friendly', Gmail: 'professional', Codex: 'technical', Notes: 'verbatim',
};

export function WritingSettings({ initial, instant }: { initial: WritingPreferences; instant: boolean }) {
  const [prefs, setPrefs] = useState(initial);
  const [name, setName] = useState('');
  const [style, setStyle] = useState<WritingStyle>('natural');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      void getSettings().then(settings => {
        if (current === generation && settings?.writing) setPrefs(settings.writing);
      }).catch(() => {});
    };
    window.addEventListener('focus', refresh);
    return () => { generation++; window.removeEventListener('focus', refresh); };
  }, []);

  async function change(change: WritingChange) {
    setBusy(true);
    setError('');
    try {
      setPrefs(await changeWriting(change));
      if (change.kind === 'app' && change.style) setName('');
      if (change.kind === 'approve') { setFrom(''); setTo(''); }
    } catch (e) {
      setError(errMsg(e, 'Couldn’t save this writing preference.'));
    } finally {
      setBusy(false);
    }
  }

  const learned = prefs.shorter >= 3 && prefs.shorter > 2 * prefs.longer ? 'Concise'
    : prefs.longer >= 3 && prefs.longer > 2 * prefs.shorter ? 'Keep detail' : null;
  const reviewed = prefs.terms.filter(entry => entry.approved || entry.count >= 2);
  return <>
    <Row label="Eavesy Voice" hint={modes.find(m => m.value === (prefs.voice ?? 'dictate'))?.hint}>
      <Select label="Eavesy Voice mode" value={prefs.voice ?? 'dictate'} options={modes} disabled={busy}
        onChange={mode => void change({ kind: 'voice', mode })} />
    </Row>
    {prefs.voice && prefs.voice !== 'dictate' && <p className="ev-set-hint">
      Local formatting overrides app styles. Transcription and sync settings stay the same.
      {(prefs.voice === 'showAndTell' || prefs.voice === 'recall') && ' Live typing pauses for review.'}
    </p>}
    <Switch checked={prefs.spoken} disabled={busy} label="Follow spoken day changes"
      hint="Say “Monday, actually change that to Thursday” to keep Thursday. Works offline."
      onCheckedChange={enabled => void change({ kind: 'spoken', enabled })} />
    <details>
      <summary className="ev-set-label cursor-pointer">Style by app ({Object.keys(prefs.apps).length})</summary>
      <p className="ev-set-hint">Use the app’s name. Gmail also matches Gmail in a browser tab title when available. Technical uses local cleanup to preserve code and filenames.</p>
      <p className="ev-set-hint">{instant ? 'Instant mode skips AI style changes.' : 'AI styles need a connected account. An app rule overrides the project style.'}</p>
      <div className="flex flex-wrap items-center gap-2 py-2">
        <label className="ev-kb-search">
          <input {...AS_TYPED} aria-label="App for writing style" list="writing-apps" value={name} placeholder="App name"
            onChange={e => { const app = e.target.value; setName(app); if (Object.hasOwn(suggestions, app)) setStyle(suggestions[app]); }} />
        </label>
        <datalist id="writing-apps">{Object.keys(suggestions).map(app => <option key={app} value={app} />)}</datalist>
        <Select label="New app style" value={style} options={styles} onChange={setStyle} />
        <Button variant="primary" size="sm" disabled={busy || !name.trim()} onClick={() => void change({ kind: 'app', name, style })}>Save</Button>
      </div>
      {Object.entries(prefs.apps).map(([app, value]) => <Row key={app} label={app}>
        <Select label={app + ' writing style'} disabled={busy} value={value} options={styles}
          onChange={next => void change({ kind: 'app', name: app, style: next })} />
        <Button variant="quiet" size="sm" disabled={busy} onClick={() => void change({ kind: 'app', name: app, style: null })}>Remove</Button>
      </Row>)}
    </details>
    <Switch checked={prefs.learn} disabled={busy} label="Learn from edits on this device"
      hint="Keep short spelling changes and length counts locally. Repeated spellings appear for review after two edits. Account dictionary and recording sync settings stay the same."
      onCheckedChange={enabled => void change({ kind: 'learn', enabled })} />
    {prefs.learn && <Switch checked={prefs.automatic} disabled={busy} label="Adapt length when there’s no app rule"
      hint={prefs.shorter + ' shorter edits · ' + prefs.longer + ' longer edits · ' + (learned ?? 'No clear preference yet')}
      onCheckedChange={enabled => void change({ kind: 'automatic', enabled })} />}
    <details>
      <summary className="ev-set-label cursor-pointer">Local spellings and suggestions ({reviewed.length})</summary>
      <p className="ev-set-hint">Enter up to three words exactly as heard, including commas. For example, spell “API key” as “API_KEY” or “UI settings, TSX” as “ui/Settings.tsx”. Approved spellings apply across modes. Manual edits take priority.</p>
      <div className="flex flex-wrap items-center gap-2 py-2">
        <label className="ev-kb-search"><input {...AS_TYPED} aria-label="Heard as" placeholder="Heard as" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label className="ev-kb-search"><input {...AS_TYPED} aria-label="Spell as" placeholder="Spell as" value={to} onChange={e => setTo(e.target.value)} /></label>
        <Button size="sm" variant="primary" disabled={busy || !from.trim() || !to.trim()} onClick={() => void change({ kind: 'approve', from: from.trim(), to: to.trim() })}>Add</Button>
      </div>
      {reviewed.map(entry => <Row key={entry.from + '/' + entry.to} label={entry.from + ' → ' + entry.to}
        hint={entry.approved ? 'Approved' : entry.count + ' matching edits'}>
        {!entry.approved && <Button size="sm" variant="primary" disabled={busy} onClick={() => void change({ kind: 'approve', from: entry.from, to: entry.to })}>Approve</Button>}
        <Button size="sm" variant="quiet" disabled={busy} onClick={() => void change({ kind: 'forget', from: entry.from, to: entry.to })}>Forget</Button>
      </Row>)}
      <Button size="sm" variant="quiet" disabled={busy} onClick={() => void change({ kind: 'resetCounts' })}>Clear suggestions and length counts</Button>
    </details>
    {error && <p role="alert" className="ev-set-hint">{error}</p>}
  </>;
}
