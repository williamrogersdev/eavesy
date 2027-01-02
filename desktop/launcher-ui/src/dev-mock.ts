import { version } from '../../src-tauri/tauri.conf.json';
// Dev-only stand-in for the Tauri bridge, so the capture panel can be looked
// at in a plain browser: `vite dev` → /?mock (add &empty for the empty state,
// &live for a recording in progress, &setup for first-run onboarding with
// nothing allowed yet, &perms-missing for Screen Recording off, &fn=ready for
// a Mac where fn is fully set up). Settings is its own page: /settings.html?mock
// (&noclaude for a Mac without Claude Code, &mcpserver for one with the bare server).
// Either takes &agents=none|connected|problem|unread|slow-none|no-switch for the AI agents on the Mac.
// Never active in a production build.

type Handler = (e: { payload: unknown }) => void;

const HOUR = 3_600_000;

function sampleClips(now: number) {
  const clip = (id: number, kind: string, text: string, source: string, hoursAgo: number, times = 1, title = text.split('\n').find((line) => line.trim())?.trim() ?? text) => ({
    id, kind, title, text, source, firstMs: now - (hoursAgo + 1) * HOUR, lastMs: now - hoursAgo * HOUR, times,
    width: kind === 'image' ? 480 : 0, height: kind === 'image' ? 300 : 0, chars: text.length, words: text.split(/\s+/).filter(Boolean).length, bytes: kind === 'image' ? 184_320 : text.length,
    image: kind === 'image' ? '/mock/clip.png' : null,
  });
  return [
    clip(1, 'text', 'Open the change in the browser preview, click through it, and take a screenshot of each state, including the empty and error ones.\n\nFix anything that looks off before saying it is done.', 'Claude', 0.05, 2),
    clip(2, 'link', 'https://eavesy.com/docs/shortcuts', 'Safari', 0.4),
    clip(3, 'text', 'bun run build && bunx tsc --noEmit', 'Ghostty', 1.2, 4),
    clip(4, 'image', '', 'Figma', 2, 1, 'Image · 480 × 300'),
    clip(5, 'text', 'export function pasteLabel(target: string | null): string {\n  return target ? `Paste to ${target}` : \'Paste\';\n}', 'Cursor', 3.5),
    clip(6, 'file', '/Users/robin/Downloads/Q4 plan.pdf', 'Finder', 5, 1, 'Q4 plan.pdf'),
    clip(7, 'text', 'Thanks, that works. Thursday at 10 is good for me.', 'Mail', 26),
    clip(8, 'link', 'https://github.com/tauri-apps/tauri/releases', 'Arc', 29),
    clip(9, 'text', 'robin@example.com', 'Notes', 31, 6),
    clip(10, 'text', '4f2a9c1', 'Ghostty', 52),
    clip(11, 'text', 'The capture panel ships first and the HUD restyle follows.', 'Linear', 75),
    clip(12, 'text', 'SELECT id, title FROM clips ORDER BY last_ms DESC LIMIT 50;', 'TablePlus', 99),
  ];
}

function sampleRecordings(now: number) {
  const day = 24 * HOUR;
  return [
    { id: 'r1', title: 'Dictation', started_at_ms: now - 0.2 * HOUR, duration_sec: 14, source: 'dictation', status: 'complete', has_audio: true, transcript: 'Remind me to send Priya the revised onboarding deck before Thursday, and ask whether the pricing page copy is final.' },
    { id: 'r2', title: 'Screenshot', started_at_ms: now - 0.9 * HOUR, duration_sec: 0, source: 'screenshot', status: 'complete', has_audio: false },
    { id: 'r3', title: 'Weekly design sync', started_at_ms: now - 2.5 * HOUR, duration_sec: 1840, source: 'both', status: 'complete', has_audio: true, summary: '# Summary\n\nThe capture panel ships first and the HUD restyle follows. The empty state keeps the mascot but loses its second paragraph.\n\n## Decisions\n\n- The capture panel ships before the HUD restyle\n- The screenshot folder watcher is on by default\n\n## Action items\n\n- Sam checks drag and drop on a real Mac\n\n## Open questions\n\n- Should imported audio be transcribed automatically or only on request?\n', transcript: 'We agreed the capture panel ships first and the HUD restyle follows. Sam will check the drag and drop on a real Mac. The empty state keeps the mascot but loses the second paragraph. Open question: whether imported audio should be transcribed automatically or only on request. We also talked through the tray icon, which now swaps to the recording glyph while the mic is live, and the screenshot folder watcher, which is now on by default.' },
    { id: 'r4', title: 'Note', started_at_ms: now - day - 3 * HOUR, duration_sec: 0, source: 'note', status: 'complete', has_audio: false, transcript: 'Ideas for the onboarding email:\n- lead with the mascot\n- one screenshot, not three', unsynced: true },
    { id: 'r6', title: 'Handoff: onboarding email', started_at_ms: now - day - 4 * HOUR, duration_sec: 0, source: 'note', status: 'complete', has_audio: false, saved_by: 'Claude Code', updated_at_ms: now - 0.1 * HOUR, transcript: 'The draft is in the repo under docs/email. Two open points: the subject line, and which screenshot leads.' },
    { id: 'r5', title: 'Talk', started_at_ms: now - day - 5 * HOUR, duration_sec: 42, source: 'mic', status: 'processing', has_audio: true },
  ];
}

const SHOT = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#cfd8e8"/><stop offset="1" stop-color="#8fa3c4"/></linearGradient></defs><rect width="480" height="300" fill="url(#g)"/><rect x="30" y="30" width="250" height="16" rx="8" fill="#fff" opacity=".8"/><rect x="30" y="62" width="400" height="10" rx="5" fill="#fff" opacity=".55"/><rect x="30" y="82" width="360" height="10" rx="5" fill="#fff" opacity=".55"/><rect x="30" y="130" width="420" height="140" rx="12" fill="#fff" opacity=".4"/></svg>',
);

export function installDevMock(): void {
  const params = new URLSearchParams(window.location.search);
  // Browsers preview the native panel by default; ?web opens the web palette.
  // A real Tauri webview always keeps its native bridge.
  if (window.__TAURI__ || (params.has('web') && !params.has('mock'))) return;
  const now = Date.now();
  const recordings = params.has('empty') ? [] : sampleRecordings(now);
  if (params.has('history')) {
    recordings.splice(0, recordings.length, ...Array.from({ length: 56 }, (_, i) => ({
      id: `history-${i}`, title: `History fixture ${i}`, started_at_ms: now - i * HOUR,
      duration_sec: 3600, source: 'both', status: 'complete', has_audio: true,
      transcript: `Capture ${i}. ${'Synthetic meeting words. '.repeat(200)} ${i === 55 ? 'hidden-search-needle' : 'full-transcript-tail'}`,
    })));
  }
  if (window.location.pathname.endsWith('clipboard.html') && !params.has('empty')) {
    // The clipboard panel's grid wants more than one screenshot.
    recordings.push(...Array.from({ length: 10 }, (_, i) => ({ id: `shot-${i}`, title: 'Screenshot', started_at_ms: now - (2 + i * 7) * HOUR, duration_sec: 0, source: 'screenshot', status: 'complete', has_audio: false })));
  }
  const clips = params.has('empty') ? [] : sampleClips(now);
  const downloads = params.has('empty') ? [] : sampleDownloads(now);
  let copiedText = '';
  const live = params.has('live');
  const settings = {
    writing: { voice: 'dictate', apps: {}, learn: false, automatic: false, spoken: false, terms: [] as { from: string; to: string; count: number; approved: boolean }[], shorter: 0, longer: 0 },
    toggle_hotkey: 'Cmd+Shift+Space', dictation_hotkey: 'Fn', assistant_hotkey: 'Alt+Space', screen_hotkey: 'Alt+Shift+R', control_hotkey: 'Alt+Shift+H', clipboard_hotkey: 'Alt+Shift+V', screenshots_hotkey: 'Alt+Shift+S', downloads_hotkey: 'Alt+Shift+D', note_hotkey: 'Alt+Shift+N', overview_hotkey: 'Alt+Shift+O', screenshot_hotkey: 'Alt+Shift+4', meeting_hotkey: 'Alt+Shift+M', voice_note_hotkey: 'Alt+Shift+A', clipboard_history: !params.has('clipboard-off'), device_id: 'dev', setup_completed: true,
    recordings_root: '~/Eavesy/Recordings', launcher_position: 'bottom_center', live_captions: true, add_screenshots: true,
    hud_preview_lines: params.has('lines') ? Number(params.get('lines')) : undefined, hud_translucent: params.has('solid') ? false : undefined,
    hud_tint: undefined as string | undefined, hud_opacity: undefined as number | undefined, hud_compact: false, hud_hidden: false, hud_quiet: false,
    fast_live_words: undefined as unknown, hud_result_preview: params.has('receipt') ? false : undefined as boolean | undefined,
  };
  let preferencesLoadFailures = params.has('settings-offline') ? 2 : 0;
  let preferencesSaveFailures = params.has('settings-save-failure') ? 1 : 0;
  const account = mockAccount(params.has('noprojects'), params.has('manywords'), params.has('noprompts'), params.has('nosuggestions'));
  // What eavesy.com's GET returns: everyday-word fixes ("Yeah" → "Yes") are filtered out there.
  let dictionary: { id: string; from: string; to: string; origin?: string; seen?: number; updatedAt?: number }[] = [
    { id: 'word-1', from: 'easey', to: 'Eavesy', origin: 'manual', seen: 1 },
    { id: 'word-2', from: 'cube cuddle', to: 'kubectl', origin: 'learned', seen: 3, updatedAt: Date.now() - 86_400_000 },
    { id: 'word-3', from: 'cloud code', to: 'Claude Code', origin: 'learned', seen: 1, updatedAt: Date.now() - 3_600_000 },
    { id: 'word-4', from: 'post hog', to: 'PostHog', origin: 'learned', seen: 1, updatedAt: Date.now() - 86_400_000 * 3 },
  ];
  let calendars = params.has('noconnections') ? [] : [
    {
      id: 'cal-1', provider: 'google', accountEmail: 'robin@example.com', lastSyncAt: Date.now() - 60_000, upcoming: 7, needsReconnect: false, syncFailing: new URLSearchParams(window.location.search).has('syncfailing'), canAddCalendars: false,
      calendars: [
        { id: 'robin@example.com', name: 'Robin', primary: true, selected: true },
        { id: 'team@group.calendar.google.com', name: 'Team', primary: false, selected: true },
        { id: 'side@group.calendar.google.com', name: 'Side project', primary: false, selected: false },
      ],
    },
  ];
  let mcpTokens = params.has('noconnections') ? [] : [
    { id: 'mcp-1', name: 'Claude Code', createdAt: Date.now() - 86_400_000 * 3, lastUsedAt: Date.now() - 3_600_000, expiresAt: Date.now() + 86_400_000 * 89, scopes: ['read'], usesLegacyUrl: false },
    { id: 'mcp-2', name: 'ChatGPT', createdAt: Date.now() - 86_400_000 * 20, lastUsedAt: null, expiresAt: Date.now() + 86_400_000 * 70, scopes: ['read', 'write'], usesLegacyUrl: false },
  ];
  // ?claude=added|connected|failure|slow previews each Claude Code state; signing in from "added" connects 4s later.
  const claudeMode = params.get('claude');
  const claudeCode = {
    cli: params.has('noclaude') ? null : '/Users/you/.local/bin/claude',
    plugin: claudeMode === 'added' || claudeMode === 'connected',
    server: params.has('mcpserver'),
    signIn: null as null | 'connected' | 'needsSignIn',
  };
  const claudeStatus = () => ({ ...claudeCode, signIn: claudeCode.plugin || claudeCode.server ? (claudeCode.signIn ?? 'needsSignIn') : null });
  if (claudeMode === 'connected') claudeCode.signIn = 'connected';
  const results: Record<string, unknown> = {
    get_setup_status: { paired: true, completed: true },
    claude_code_status: claudeStatus,
    connect_claude_code: async () => {
      await new Promise((resolve) => setTimeout(resolve, claudeMode === 'slow' ? 600_000 : 1200));
      if (claudeMode === 'failure') throw new Error('Step 1 of 2 (downloading Eavesy\'s plugin list from GitHub) didn\'t work. Claude Code took too long to answer. Check your connection and try again.');
      claudeCode.plugin = true;
      return claudeStatus();
    },
    sign_in_claude_code: () => { setTimeout(() => { claudeCode.signIn = 'connected'; }, 4000); return null; },
    // Allow is pressed 4s later.
    connect_computer: () => {
      if (params.has('noterminal')) throw new Error('macOS couldn\'t open Terminal.');
      setTimeout(() => {
        mcpTokens = [...['Claude Code', 'Codex', 'Gemini CLI', 'Cursor'].map((app, i) => (
          { id: `mcp-new-${i}`, name: `${app} on Studio`, createdAt: Date.now(), lastUsedAt: null, expiresAt: Date.now() + 86_400_000 * 90, scopes: ['read', 'write'], usesLegacyUrl: false, computer: 'Studio' })), ...mcpTokens];
      }, 4000);
      return null;
    },
    account_info: params.has('signedout') ? null : { name: 'Robin Avery', email: 'robin@example.com' },
    get_settings: settings,
    change_writing: ({ change }: { change: { kind: 'voice'; mode: string } | { kind: 'approve' | 'forget'; from: string; to: string } }) => {
      if (change.kind === 'voice') settings.writing.voice = change.mode;
      if (change.kind === 'approve' || change.kind === 'forget') {
        const { from, to } = change;
        settings.writing.terms = settings.writing.terms.filter(term => change.kind === 'approve'
          ? term.from.toLowerCase() !== from.toLowerCase() : term.from !== from || term.to !== to);
        if (change.kind === 'approve') settings.writing.terms.unshift({ from, to, count: 0, approved: true });
      }
      return { ...settings.writing };
    },
    capture_screen_context: () => ({
      id: crypto.randomUUID(), captured_at_ms: Date.now(), app_name: 'Safari', bundle_id: 'com.apple.Safari', window_title: 'Pricing | Example', url: 'https://example.com/pricing',
      selected_text: 'Every plan includes unlimited notes.', ax_text: 'Pricing Free Pro Team', screenshot_path: '/mock/context.jpg', screenshot_data_url: SHOT, width: 480, height: 300,
      redacted: false, permissions: { screen: true, accessibility: true },
    }),
    save_screen_context: ({ args }: { args: { id: string; user_note: string } }) => {
      recordings.unshift({ id: args.id, title: 'Pricing | Example', started_at_ms: Date.now(), duration_sec: 0, source: 'context_snapshot', status: 'complete', has_audio: false, transcript: args.user_note ?? '' });
      setTimeout(() => emit('recordings:updated'), 0);
      return { id: args.id, context_md: args.user_note };
    },
    list_recordings: ({ offset = 0, limit = 50, query = '', filter = 'all' }: Record<string, unknown>) => {
      const category = (row: (typeof recordings)[number]) => row.source === 'both' ? 'meetings' : row.source === 'screenshot' || row.source === 'context_snapshot' ? 'screens' : row.source === 'note' ? 'notes' : 'voice';
      const q = String(query).toLowerCase().trim().split(/\s+/).filter(Boolean);
      const visible = recordings.filter((row) => (filter === 'all' || category(row) === filter) && q.every((word) => `${row.title} ${row.transcript ?? ''}`.toLowerCase().includes(word)));
      const start = Number(offset); const count = Number(limit);
      return { items: visible.slice(start, start + count).map((row) => ({ ...row, transcript: row.transcript?.slice(0, 2048), transcript_truncated: (row.transcript?.length ?? 0) > 2048, revision: 1 })), next_offset: start + count < visible.length ? start + count : null,
        counts: { all: recordings.length, voice: recordings.filter((row) => category(row) === 'voice').length, meetings: recordings.filter((row) => category(row) === 'meetings').length, screens: recordings.filter((row) => category(row) === 'screens').length, notes: recordings.filter((row) => category(row) === 'notes').length } };
    },
    open_meeting: ({ id }: Record<string, unknown>) => { console.info('open meeting', id); },
    get_recording: ({ id }: Record<string, unknown>) => { const row = recordings.find((row) => row.id === id); return row ? { ...row, revision: 2 } : null; },
    set_hud_look: ({ lines, translucent, fastLiveWords, resultPreview }: Record<string, unknown>) => {
      Object.assign(settings, { hud_preview_lines: lines, hud_translucent: translucent });
      if (fastLiveWords !== undefined) settings.fast_live_words = fastLiveWords;
      if (resultPreview !== undefined) settings.hud_result_preview = Boolean(resultPreview);
      emit('hud:look', { lines, translucent, preview: settings.hud_result_preview ?? false, tint: settings.hud_tint, opacity: settings.hud_opacity });
    },
    set_hud_style: ({ tint, opacity }: Record<string, unknown>) => {
      if (tint !== undefined) settings.hud_tint = String(tint);
      if (opacity !== undefined) settings.hud_opacity = Number(opacity);
      emit('hud:look', { lines: settings.hud_preview_lines ?? 0, preview: settings.hud_result_preview ?? false, tint: settings.hud_tint, opacity: settings.hud_opacity });
    },
    set_hud_visibility: ({ show }: Record<string, unknown>) => {
      Object.assign(settings, { hud_hidden: show !== 'always', hud_quiet: show === 'never' });
    },
    hud_options: () => null,
    hud_capture_menu: ({ open }: Record<string, unknown>) => open === true,
    hud_omni_drawer: ({ open }: Record<string, unknown>) => open === true,
    hud_ask_eavesy: () => null,
    toggle_overview: () => null,
    show_launcher_search: () => null,
    focus_hud_input: () => null,
    release_hud_input: () => null,
    save_image_bytes: () => `img-${Date.now()}`,
    copy_text: ({ text }: Record<string, unknown>) => { copiedText = String(text); },
    clipboard_list: ({ query = '' }: Record<string, unknown>) => {
      const words = String(query).toLowerCase().trim().split(/\s+/).filter(Boolean);
      const items = clips.filter((clip) => words.every((word) => `${clip.title} ${clip.text}`.toLowerCase().includes(word)));
      return { items: items.map(({ id, kind, title, lastMs }) => ({ id, kind, title, lastMs })), total: items.length };
    },
    clipboard_item: ({ id }: Record<string, unknown>) => clips.find((clip) => clip.id === id) ?? null,
    clipboard_delete: ({ id }: Record<string, unknown>) => { const at = clips.findIndex((clip) => clip.id === id); if (at >= 0) clips.splice(at, 1); },
    clipboard_clear: () => { clips.length = 0; },
    clipboard_use: ({ id, paste }: Record<string, unknown>) => { copiedText = clips.find((clip) => clip.id === id)?.text ?? ''; return paste ? 'pasted' : 'copied'; },
    capture_library_id: ({ id }: Record<string, unknown>) => `cap_${id}`,
    clipboard_save: ({ id }: Record<string, unknown>) => `cap_clip_${id}`,
    clipboard_use_capture: ({ paste }: Record<string, unknown>) => paste ? 'pasted' : 'copied',
    downloads_list: ({ query = '' }: Record<string, unknown>) => {
      const needle = String(query).toLowerCase().trim();
      const items = downloads.filter((item) => !needle || item.name.toLowerCase().includes(needle) || item.kind.includes(needle) || item.ext.includes(needle));
      return { items: items.map(({ image: _i, text: _t, truncated: _c, ...row }) => row), total: items.length, folder: '/Users/you/Downloads' };
    },
    download_item: ({ path }: Record<string, unknown>) => downloads.find((item) => item.path === path) ?? null,
    clipboard_use_download: ({ paste }: Record<string, unknown>) => paste ? 'pasted' : 'copied',
    clipboard_drag_download: () => null,
    clipboard_drag_capture: () => null,
    clipboard_drag_clip: () => null,
    set_clipboard_history: ({ enabled }: Record<string, unknown>) => { settings.clipboard_history = Boolean(enabled); },
    sync_status: { signedOut: false },
    check_permissions: { mic: true, micAsked: true, screen: !params.has('perms-missing'), accessibility: true, speech: true, inputMonitoring: true, notifications: !params.has('perms-missing') },
    get_hud_state: live
      ? { phase: 'recording', sessionId: 's-live', mode: 'audio', startedAtMs: now - 23_000 }
      : { phase: 'idle', sessionId: null },
    get_screenshot_folder: '~/Desktop',
    ...assistantMock(params.has('eavesy-empty'), (event, payload) => emit(event, payload)),
    get_app_info: { name: 'Eavesy', version, update: params.has('update') ? { state: 'available', version: '9.9.9', notes: null, currentVersion: version } : { state: 'upToDate', currentVersion: version } },
    capture_media: '/mock/shot.png',
    capture_thumbnail: '/mock/shot.png',
    list_projects: params.has('noprojects') ? [] : [
      { id: 'p-eavesy', name: 'eavesy', about: 'Mac meeting recorder', vocabulary: ['Tauri', 'D1'], people: null, match: [], recordingCount: 12 },
      { id: 'p-acme', name: 'Acme redesign', about: null, vocabulary: [], people: 'Maya, Alex', match: ['acme'], recordingCount: 3 },
    ],
    front_window: { app: 'Cursor', title: 'summarize.ts — eavesy' },
    account_call: (args: Record<string, unknown>) => {
      if (args.path === '/api/me' && args.method === 'GET' && preferencesLoadFailures > 0) { preferencesLoadFailures--; throw new Error('Could not reach eavesy.com'); }
      if (args.path === '/api/me' && args.method === 'PATCH' && preferencesSaveFailures > 0) { preferencesSaveFailures--; throw new Error('Could not reach eavesy.com'); }
      if (args.path === '/api/calendar-connections') {
        if (args.method === 'DELETE') { calendars = calendars.filter((c) => c.id !== (args.body as { id?: string } | null)?.id); return { ok: true }; }
        if (args.method === 'PATCH') {
          const body = args.body as { id?: string; calendars?: { id: string; selected: boolean }[] } | null;
          if (!body?.id || !Array.isArray(body.calendars)) return { error: 'invalid_request' };
          const choices = body.calendars;
          const connection = calendars.find((c) => c.id === body.id);
          if (!connection) return { error: 'not_found' };
          connection.calendars = connection.calendars.map((cal) => ({ ...cal, selected: cal.primary || (choices.find((x) => x.id === cal.id)?.selected ?? cal.selected) }));
          return { ok: true, calendars: connection.calendars };
        }
        return { available: { google: true, outlook: false }, connections: calendars };
      }
      if (args.path === '/api/agent-tasks') {
        const body = args.body as { title?: string } | null;
        if (args.method === 'POST') return { id: 'tsk_new', title: body?.title ?? '', project: null };
        return { tasks: [{ id: 'tsk_1', title: 'Invoice export drops the last row', project: 'Repackify' }, { id: 'tsk_2', title: 'Onboarding email has the wrong link', project: null }], more: false };
      }
      if (args.path === '/api/mcp-tokens') {
        if (args.method === 'DELETE') { mcpTokens = mcpTokens.filter((token) => token.id !== (args.body as { id?: string } | null)?.id); return { ok: true }; }
        return mcpTokens;
      }
      return account(args);
    },
    dictionary_request: ({ method, body }: Record<string, unknown>) => {
      const fields = (body ?? {}) as { from?: string; to?: string; id?: string; entries?: { from: string; to: string }[] };
      const upsert = ({ from, to }: { from: string; to: string }) => {
        const kept = dictionary.filter((entry) => entry.from.toLowerCase() !== from.toLowerCase());
        dictionary = [{ id: `word-${Date.now()}-${kept.length}`, from, to, origin: 'manual', seen: 1 }, ...kept];
      };
      if (method === 'PUT' && fields.entries) {
        fields.entries.forEach(upsert);
        return { learned: fields.entries.length, skipped: 0, status: 'saved' };
      }
      if (method === 'PUT' && fields.from && fields.to) upsert({ from: fields.from, to: fields.to });
      if (method === 'DELETE') dictionary = dictionary.filter((entry) => entry.id !== fields.id);
      return method === 'GET' ? { entries: dictionary } : { learned: 1, status: 'saved' };
    },
    agent_transcript: 'Rename `summarize.ts` to `summary.ts` and update the imports.',
    restyle_dictation: ({ text, style, forAgents }: Record<string, unknown>) => {
      if (forAgents) return `Remind me to do two things before Thursday:\n\n1. Send Priya the revised onboarding deck.\n2. Ask her whether the pricing page copy is final.`;
      const tones: Record<string, string> = {
        professional: 'Please remind me to send Priya the revised onboarding deck before Thursday and to confirm whether the pricing page copy is final.',
        friendly: 'Hey, remember to send Priya the updated onboarding deck before Thursday! And check in on whether the pricing page copy is good to go.',
        concise: 'Before Thursday: send Priya the revised onboarding deck; ask if pricing page copy is final.',
      };
      return tones[String(style)] ?? String(text);
    },
    live_transcript: live ? [{ startMs: 0, endMs: 4000, track: 'mic', text: 'so the plan for this week is to finish the panel and then', provisional: true }] : [],
    // ⌘V in the panel: text lands in the composer as a draft.
    paste_to_composer: () => ({ kind: 'text', text: copiedText || 'Pasted from the clipboard' }),
    save_note: ({ text }: Record<string, unknown>) => {
      const id = `note-${Date.now()}`;
      recordings.unshift({ id, title: 'Note', started_at_ms: Date.now(), duration_sec: 0, source: 'note', status: 'complete', has_audio: false, transcript: String(text) });
      setTimeout(() => emit('recordings:updated'), 0);
      return id;
    },
    import_files: ({ paths }: Record<string, unknown>) => ({ ids: Array.isArray(paths) ? paths.map(String) : [], skipped: [] }),
    cancel_history_search: null,
    // The real app opens the Settings window; the browser preview opens its page.
    show_settings: () => { window.open(`settings.html${window.location.search || '?mock'}`, 'eavesy-settings'); },
    open_privacy_settings: null,
    set_panel_pinned: null,
    set_project_choice: null,
  };
  if (params.has('setup')) installSetupMock(results);
  const listeners = new Map<string, Handler[]>();
  const emit = (event: string, payload: unknown = null) => listeners.get(event)?.forEach((handler) => handler({ payload }));
  const hotkeys = { ...mockHotkeys(settings, params.get('fn') === 'ready'), ...mockAgentSetup() };
  (window as unknown as { __evMock: unknown }).__evMock = { reviewVoice: (draft: unknown) => emit('launcher:screen-context', draft), fnTap: () => emit('hotkeys:fn-tap'), refreshHistory: () => emit('recordings:updated'), opened: () => emit('launcher:opened'), show: (filter: string) => emit('launcher:search', { query: '', filter }), get copiedText() { return copiedText; } };
  window.__TAURI__ = {
    core: {
      convertFileSrc: () => SHOT,
      invoke: <T>(cmd: string, args?: Record<string, unknown>) => {
        console.debug('[mock invoke]', cmd, args);
        if (cmd === 'translation_request' || cmd === 'read_clipboard_text') return Promise.reject(new Error('Open the Mac app to translate, or use the signed-in web app. This preview uses sample captures.'));
        if (cmd in hotkeys) return hotkeys[cmd](args ?? {}) as Promise<T>;
        const value = cmd in results ? results[cmd] : null;
        return Promise.resolve((typeof value === 'function' ? (value as (a: Record<string, unknown>) => unknown)(args ?? {}) : value) as T);
      },
    },
    event: {
      listen: (event: string, handler: Handler) => {
        listeners.set(event, [...(listeners.get(event) ?? []), handler]);
        return Promise.resolve(() => {
          listeners.set(event, (listeners.get(event) ?? []).filter((h) => h !== handler));
        });
      },
    },
    webview: { getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }) },
  } as unknown as NonNullable<Window['__TAURI__']>;
}

/** First run: signed out, nothing allowed. Each request grants its permission, like clicking Allow. */
function installSetupMock(results: Record<string, unknown>): void {
  const kinds = ['mic', 'speech', 'screen', 'accessibility', 'inputMonitoring', 'notifications'] as const;
  const granted = new Set<string>();
  const query = new URLSearchParams(location.search);
  // ?macos=27.3 names the list as that macOS does; &limited has Eavesy in it for chosen apps only.
  const controlList = query.get('macos') === '27.3' ? 'System & App Protection Override' : 'Accessibility';
  const limited = query.has('limited');
  let paired = false;
  const permissions = () => ({
    ...Object.fromEntries(kinds.map((kind) => [kind, granted.has(kind)])),
    micAsked: granted.has('mic'),
    controlList,
    status: Object.fromEntries(kinds.map((kind) => [kind, granted.has(kind) ? 'granted' : limited && kind === 'accessibility' ? 'limited' : kind === 'screen' || kind === 'accessibility' ? 'notGranted' : 'notDetermined'])),
  });
  const grant = (kind: (typeof kinds)[number], value: unknown = permissions) => () => {
    granted.add(kind);
    return typeof value === 'function' ? (value as () => unknown)() : value;
  };
  Object.assign(results, {
    get_setup_status: () => ({ paired, completed: false }),
    account_info: () => (paired ? { name: 'Robin Avery', email: 'robin@example.com' } : null),
    pair_device: () => { paired = true; return null; },
    check_permissions: permissions,
    request_microphone: grant('mic'),
    request_speech: grant('speech'),
    request_screen: grant('screen'),
    request_accessibility: grant('accessibility', true),
    request_input_monitoring: grant('inputMonitoring', 'granted'),
    request_notifications: grant('notifications', 'granted'),
  });
}

type Bindings = { toggle_hotkey: string; dictation_hotkey: string; assistant_hotkey: string; screen_hotkey: string; control_hotkey: string; clipboard_hotkey: string; screenshots_hotkey: string; downloads_hotkey: string; note_hotkey: string; overview_hotkey: string };
type Action = 'toggle' | 'dictation' | 'assistant' | 'screen' | 'control' | 'clipboard' | 'screenshots' | 'downloads' | 'note' | 'overview';
const ACTIONS: Action[] = ['toggle', 'dictation', 'assistant', 'screen', 'control', 'clipboard', 'screenshots', 'downloads', 'note', 'overview'];
const DEFAULTS: Record<Action, string> = { toggle: 'Cmd+Shift+Space', dictation: 'Cmd+Shift+D', assistant: 'Alt+Space', screen: 'Alt+Shift+R', control: 'Alt+Shift+H', clipboard: 'Alt+Shift+V', screenshots: 'Alt+Shift+S', downloads: 'Alt+Shift+D', note: 'Alt+Shift+N', overview: 'Alt+Shift+O' };
const COMMON: Record<string, string> = { C: 'Copy', V: 'Paste', X: 'Cut', A: 'Select All', Z: 'Undo', S: 'Save', Q: 'Quit', W: 'Close' };

/** A rough stand-in for hotkeys.rs + shortcut_conflicts.rs, enough to see every Settings state. */
function mockHotkeys(settings: Bindings, fnReady: boolean): Record<string, (args: Record<string, unknown>) => Promise<unknown>> {
  const key = (action: unknown) => `${String(action)}_hotkey` as keyof Bindings;
  const holder = (action: unknown, accel: string) => ACTIONS.find((other) => other !== action && !!accel && settings[key(other)] === accel);
  const validate = (accel: string) => {
    if (!accel || accel === 'Fn' || /^F([1-9]|1[0-2])$/.test(accel) || /(^|\+)(Cmd|Ctrl|Alt)\+/.test(accel)) return null;
    return { kind: 'needsModifier' };
  };
  const plan = (action: unknown, accel: string, swap: boolean) => {
    const refused = validate(accel);
    if (refused) return refused;
    const taken = holder(action, accel);
    if (taken) {
      if (!swap) return { kind: 'taken', by: taken };
      settings[key(taken)] = settings[key(action)];
    }
    settings[key(action)] = accel;
    return null;
  };
  return {
    check_hotkey: ({ action, accelerator }) => {
      const accel = String(accelerator);
      const taken = holder(action, accel);
      const refused = validate(accel) ?? (taken ? { kind: 'taken', by: taken } : null);
      if (refused) return Promise.reject(refused);
      if (accel === 'Cmd+Space') return Promise.resolve({ kind: 'system', name: 'Spotlight' });
      const common = /^Cmd\+([A-Z])$/.exec(accel)?.[1];
      return Promise.resolve(common && COMMON[common] ? { kind: 'common', name: COMMON[common] } : null);
    },
    set_hotkey: ({ action, accelerator, swap }) => {
      const refused = plan(action, String(accelerator), swap === true);
      return refused ? Promise.reject(refused) : Promise.resolve(null);
    },
    reset_all_hotkeys: () => {
      settings.toggle_hotkey = DEFAULTS.toggle;
      settings.dictation_hotkey = DEFAULTS.dictation;
      settings.assistant_hotkey = DEFAULTS.assistant;
      settings.screen_hotkey = DEFAULTS.screen;
      settings.control_hotkey = DEFAULTS.control;
      settings.clipboard_hotkey = DEFAULTS.clipboard;
      settings.screenshots_hotkey = DEFAULTS.screenshots;
      settings.downloads_hotkey = DEFAULTS.downloads;
      return Promise.resolve(null);
    },
    get_hotkey_defaults: () => Promise.resolve(DEFAULTS),
    get_settings: () => Promise.resolve({ ...settings }),
    fn_status: () => Promise.resolve(fnReady ? { input_monitoring: true, globe_action: 'do_nothing' } : { input_monitoring: false, globe_action: 'emoji' }),
    suspend_hotkeys: ({ suspended }) => Promise.resolve(suspended === true && fnReady),
    machine_inventory: () => Promise.resolve(MACHINE),
    machine_worktree_details: ({ paths }) => later(500, (paths as string[]).flatMap((path) => { const found = MACHINE_DETAILS[path]; return found ? [{ path, ...found }] : []; })),
    machine_repo_prs: ({ repo }) => later(1200, { available: true, prs: MACHINE_PRS[repo as string] ?? [] }),
    machine_worktree_size: ({ path }) => later(700, MACHINE_SIZES[path as string] ?? 180_000_000),
    machine_open_worktree: () => Promise.resolve(null),
    machine_open_pr: () => Promise.resolve(null),
    machine_clean: ({ worktrees }) => Promise.resolve((worktrees as string[]).map((path) => ({ target: path, ok: true, message: null, restore: `git -C '/Users/w/Developer/eavesy' worktree add '${path}' 'some-branch'` }))),
  };
}

/** Setup and Settings → Connections: the agents found on this Mac and the switch for them. */
function mockAgentSetup(): Record<string, (args: Record<string, unknown>) => Promise<unknown>> {
  const info = {
    running: true, address: '127.0.0.1:47631', url: 'http://127.0.0.1:47631/mock', token: 'mock',
    workspaceCommand: '/Applications/Eavesy.app/Contents/MacOS/eavesy', workspaceEnabled: false,
  };
  const mode = new URLSearchParams(location.search).get('agents');
  const agents = mode?.endsWith('none') ? [] : [
    { id: 'codex', configured: false, ready: false, problem: mode === 'problem' ? 'Its settings file can’t be read' : null },
    { id: 'claude', configured: true, ready: true, problem: null },
    { id: 'claude-app', configured: false, ready: false, problem: null },
  ];
  if (mode === 'connected') for (const agent of agents) agent.configured = agent.ready = true;
  const levels = [
    { id: 'T/claude', name: 'Claude Code', level: 'big_steps', lasts: 'always', stopped: false },
    { id: 'T/codex', name: 'Codex', level: 'full', lasts: 'always', stopped: true },
    { id: 'run:7:99', name: '“node” from A Rather Long Developer Name Incorporated, LLC', level: 'ask', lasts: 'agent', stopped: false },
  ];
  return {
    get_local_mcp_info: () => Promise.resolve({ ...info }),
    agent_levels: () => Promise.resolve(levels.map((agent) => ({ ...agent }))),
    set_agent_level: async ({ id, level }) => {
      // The Mac asks for a fingerprint here.
      await later(600, null);
      for (const agent of levels) if (agent.id === id) Object.assign(agent, { level, stopped: false });
      return levels.map((agent) => ({ ...agent }));
    },
    set_workspace_stdio: ({ enabled }) => { if (mode === 'no-switch') return Promise.reject(new Error('no switch')); info.workspaceEnabled = enabled === true; return Promise.resolve(null); },
    agent_defaults: ({ action, clients }) => {
      if (mode === 'unread') return Promise.reject(new Error('unread'));
      for (const agent of agents) {
        if (action !== 'status' && (clients as string[]).includes(agent.id)) agent.configured = agent.ready = action === 'enable';
      }
      return later(mode === 'slow-none' ? 3000 : 0, agents.map((agent) => ({ ...agent })));
    },
  };
}

/** Resolves after `ms`, like the real commands that look at git. */
function later<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

const EAVESY = '/Users/w/Developer/eavesy';
const REPACKIFY = '/Users/w/Developer/repackify';
const DAY = 86_400_000;
const AT = Date.now();

/** Settings → This Mac (machine/mod.rs `Inventory`). The quick pass: rows that need a closer look say `settled: false`. */
const MACHINE = {
  repos: [EAVESY, REPACKIFY],
  worktrees: [
    { path: `${EAVESY}/.claude/worktrees/agent-a2f49f3017eaff5e0`, repo: EAVESY, branch: 'feat/agent-reply-suggestion', status: 'stale', settled: false },
    { path: '/private/tmp/eavesy-oxlint-pr', repo: EAVESY, branch: 'codex/oxlint-parity', status: 'stale', settled: false },
    { path: `${EAVESY}/.claude/worktrees/hud-fix`, repo: EAVESY, branch: 'claude/hud-fix', status: 'unmerged', settled: false },
    { path: `${EAVESY}/.claude/worktrees/settings-race`, repo: EAVESY, branch: 'claude/settings-race', status: 'unmerged', settled: false },
    { path: `${EAVESY}/.claude/worktrees/sharp-hodgkin-5cf282`, repo: EAVESY, branch: 'claude/machine-inventory', status: 'in_use', settled: true },
    { path: `${EAVESY}/.claude/worktrees/old-experiment`, repo: EAVESY, branch: null, status: 'locked', settled: true },
    { path: `${REPACKIFY}/.claude/worktrees/bol-timing`, repo: REPACKIFY, branch: 'claude/bol-timing', status: 'unmerged', settled: false },
    { path: `${REPACKIFY}/.claude/worktrees/wip`, repo: REPACKIFY, branch: 'claude/wip', status: 'stale', settled: false },
  ],
  leftovers: [
    ...Array.from({ length: 98 }, (_, i) => ({ pid: 8000 + i, started_us: 1_792_000_000_000_000 + i, name: 'git', exe: '/opt/homebrew/Cellar/git/2.56.0_1/bin/git', cwd: '/Users/w', session_id: null, helpers: 0, ports: [] })),
    { pid: 4191, started_us: 1_792_000_000_000_000, name: 'node', exe: '/opt/homebrew/bin/node', cwd: '/Users/w/Developer/vinext/tests/fixtures/pages-i18n', session_id: 'abc', helpers: 2, ports: [4191] },
  ],
  zombies: [],
  ports: [
    { port: 4191, address: '127.0.0.1', pid: 4191, name: 'node', cwd: '/Users/w/Developer/vinext/tests/fixtures/pages-i18n', owner: 'leftover' },
    { port: 27925, address: '127.0.0.1', pid: 5100, name: 'convex-local-backend', cwd: '/Users/w/Developer/repackify/.claude/worktrees/lint-tooling', owner: 'session' },
    { port: 7265, address: '127.0.0.1', pid: 700, name: 'Raycast', cwd: '/', owner: 'other' },
  ],
};

/** The closer look for each mock worktree (machine/mod.rs `WorktreeDetail`). */
const MACHINE_DETAILS: Record<string, Record<string, unknown>> = {
  [`${EAVESY}/.claude/worktrees/agent-a2f49f3017eaff5e0`]: { status: 'stale', merged_via: 'squash', changes: 0, last_commit_ms: AT - 9 * DAY, last_activity_ms: AT - 9 * DAY, base: 'origin/main', ahead: 3, behind: 41 },
  '/private/tmp/eavesy-oxlint-pr': { status: 'stale', merged_via: 'ancestor', changes: 0, last_commit_ms: AT - 40 * DAY, last_activity_ms: AT - 40 * DAY, base: 'origin/main', ahead: 0, behind: 120 },
  [`${EAVESY}/.claude/worktrees/hud-fix`]: { status: 'unmerged', merged_via: null, changes: 2, last_commit_ms: AT - 3 * 3_600_000, last_activity_ms: AT - 3_600_000, base: 'origin/main', ahead: 2, behind: 5 },
  [`${EAVESY}/.claude/worktrees/settings-race`]: { status: 'unmerged', merged_via: null, changes: 0, last_commit_ms: AT - 2 * DAY, last_activity_ms: AT - 2 * DAY, base: 'origin/main', ahead: 1, behind: 9 },
  [`${EAVESY}/.claude/worktrees/sharp-hodgkin-5cf282`]: { status: 'in_use', merged_via: null, changes: 4, last_commit_ms: AT - 600_000, last_activity_ms: AT - 60_000, base: 'origin/main', ahead: 1, behind: 0 },
  [`${EAVESY}/.claude/worktrees/old-experiment`]: { status: 'locked', merged_via: null, changes: 0, last_commit_ms: AT - 90 * DAY, last_activity_ms: AT - 90 * DAY, base: 'origin/main', ahead: 6, behind: 300 },
  [`${REPACKIFY}/.claude/worktrees/bol-timing`]: { status: 'unmerged', merged_via: null, changes: 0, last_commit_ms: AT - 5 * DAY, last_activity_ms: AT - 5 * DAY, base: 'origin/main', ahead: 4, behind: 20 },
  [`${REPACKIFY}/.claude/worktrees/wip`]: { status: 'dirty', merged_via: 'ancestor', changes: 0, last_commit_ms: AT - 20 * DAY, last_activity_ms: AT - 20 * DAY, base: 'origin/main', ahead: 0, behind: 60 },
};

const MACHINE_PRS: Record<string, { number: number; state: 'open' | 'merged' | 'closed'; branch: string; url: string }[]> = {
  [EAVESY]: [
    { number: 231, state: 'merged', branch: 'feat/agent-reply-suggestion', url: 'https://github.com/eavesy/eavesy/pull/231' },
    { number: 249, state: 'open', branch: 'claude/hud-fix', url: 'https://github.com/eavesy/eavesy/pull/249' },
  ],
  [REPACKIFY]: [],
};

const MACHINE_SIZES: Record<string, number> = {
  [`${EAVESY}/.claude/worktrees/agent-a2f49f3017eaff5e0`]: 1_450_000_000,
  '/private/tmp/eavesy-oxlint-pr': 380_000_000,
  [`${EAVESY}/.claude/worktrees/hud-fix`]: 910_000_000,
};

/** eavesy.com's /api/me and /api/projects, enough to edit them in Settings. */
function mockAccount(noProjects: boolean, manyWords: boolean, noPrompts = false, noSuggestions = false): (args: Record<string, unknown>) => unknown {
  const meetingModes = new Map<string, string>();
  const many = ['Anthropic', 'Cloudflare', 'Durable Objects', 'Vectorize', 'SpeechAnalyzer', 'ScreenCaptureKit', 'TanStack', 'Drizzle', 'Clerk', 'PostHog', 'Homebrew', 'notarytool', 'Sparkle', 'Rolldown', 'Vite', 'Zod', 'Tailwind', 'lucide', 'Bun', 'wrangler', 'Priya Raman', 'Dana Okafor', 'Mateo Silva', 'Kenji Ito', 'Aisha Khan', 'Lukas Weber'];
  const me: Record<string, unknown> = {
    meetingCaptureDefault: 'mac',
    notetakerName: null,
    notetakerJoinsAs: "Robin Avery's Notetaker",
    notetakerAvailable: true,
    spokenLanguages: ['en'],
    dictationStyle: 'concise',
    dictationForAgents: true,
    dictationAttachTranscript: false,
    notesModel: null,
    assistantModel: 'claude-opus-5-5',
    assistantEffort: 'medium',
    hasAnthropicKey: false,
    anthropicKeyHint: null,
    hasOpenAiKey: false,
    openAiKeyHint: null,
    hasGeminiKey: false,
    geminiKeyHint: null,
    hasOpenRouterKey: false,
    openRouterKeyHint: null,
    customVocabulary: manyWords
      ? Array.from({ length: 140 }, (_, i) => (i < many.length ? many[i] : `${many[i % many.length]} ${Math.floor(i / many.length) + 1}`))
      : ['Eavesy', 'Priya Raman', 'Kubernetes'],
  };
  let projects = noProjects ? [] : [
    { id: 'p-eavesy', name: 'eavesy', about: 'Mac meeting recorder', vocabulary: ['Tauri', 'D1', 'wrangler'], people: null, match: [], dictationStyle: 'concise', dictationForAgents: true, recordingCount: 12 },
    { id: 'p-acme', name: 'Acme redesign', about: null, vocabulary: [], people: null, match: ['acme'], recordingCount: 3 },
  ];
  const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'prompt';
  let prompts = noPrompts ? [] : [
    { id: 'prm-triage', name: 'Triage support tickets', slug: 'triage-support-tickets', body: 'Search through all the open support tickets, debug each one, and write a plan to fix them.\n\nThen implement the plan, one ticket at a time, with a test for each fix.', useCount: 14, lastUsedAt: Date.now() - 3_600_000, updatedAt: Date.now() },
    { id: 'prm-review', name: 'Review this PR', slug: 'review-this-pr', body: 'Review the current diff for bugs first, then simplifications. Focus on {{details}}.', useCount: 6, lastUsedAt: null, updatedAt: Date.now() },
  ];
  const triage = prompts.find((p) => p.id === 'prm-triage');
  let feedback = !triage ? [] : [
    { id: 'afb-1', source: 'Claude Code', mcpTokenId: 'mcp-1', kind: 'unclear', targetType: 'prompt', targetId: triage.id, targetLabel: triage.name, targetVersion: triage.updatedAt, excerpt: 'debug each one', explanation: 'It doesn’t say what to do with tickets that are already fixed, so I reopened two of them.', suggestedRewrite: triage.body.replace('debug each one', 'debug each one that is still open'), createdAt: Date.now() - 2 * 3_600_000 },
    { id: 'afb-2', source: 'Codex', mcpTokenId: 'mcp-2', kind: 'poor_prompt', targetType: 'prompt', targetId: triage.id, targetLabel: triage.name, targetVersion: triage.updatedAt, excerpt: null, explanation: 'Asking for “a test for each fix” led to tests that only checked the happy path. Ask for a regression test that fails before the fix.', suggestedRewrite: null, createdAt: Date.now() - 26 * 3_600_000 },
    { id: 'afb-3', source: 'Claude Code', mcpTokenId: 'mcp-1', kind: 'typo', targetType: 'meeting', targetId: 'meet-1', targetClientId: 'r3', targetLabel: 'Weekly design sync', targetVersion: null, excerpt: 'the tray icon', explanation: 'Tray is misheard: the rest of the sentence is about the menu bar icon.', suggestedRewrite: 'the menu bar icon', createdAt: Date.now() - 3_600_000 },
  ];
  return ({ method, path, body }) => {
    const fields = (body ?? {}) as Record<string, unknown>;
    // What eavesy.com suggests from recent dictations; ?nosuggestions is an account with too few.
    if (path === '/api/prompts/suggestions') {
      return new Promise((resolve) => setTimeout(() => resolve(noSuggestions ? { suggestions: [], source: 'none' } : { source: 'dictations', suggestions: [
        { name: 'Ship it as a PR', why: 'You asked agents to open a PR and turn on auto-merge in 7 dictations.', body: 'Commit with a conventional message, push, open a pull request ready for review and turn on auto-merge. Watch the checks and fix anything that fails until it merges.\n\n{{details}}' },
        { name: 'Check it in the browser', why: 'You often asked agents to screenshot the change before calling it done.', body: 'Open the change in the browser preview, click through it, and take a screenshot of each state, including empty and error states. Fix anything that looks off before telling me it’s done.' },
      ] }), 900));
    }
    // What agents reported over MCP: two on the triage prompt, one on the design sync recording (r3).
    if (path === '/api/agent-feedback') {
      if (method === 'PATCH') { const gone = new Set((fields.ids as string[]) ?? []); feedback = feedback.filter((f) => !gone.has(f.id)); return fields.status === 'applied' ? { applied: gone.size } : { dismissed: gone.size }; }
      return { items: feedback };
    }
    if (path === '/api/agent-feedback/merge') {
      const prompt = prompts.find((p) => p.id === fields.promptId)!;
      return new Promise((resolve) => setTimeout(() => resolve({
        body: 'Search all open support tickets. For each one, find the cause and write a plan to fix it.\n\nThen implement the plan one ticket at a time, with a regression test for each fix. Skip tickets that are already fixed and say which.',
        summary: 'Says what to do with tickets that are already fixed, and asks for regression tests.',
        basedOn: prompt.body,
        ids: feedback.filter((f) => f.targetId === prompt.id).map((f) => f.id),
      }), 900));
    }
    if (path === '/api/agent-feedback/apply') {
      const done = new Set(fields.ids as string[]);
      feedback = feedback.filter((f) => !done.has(f.id));
      prompts = prompts.map((p) => (p.id === fields.promptId ? { ...p, body: String(fields.body), updatedAt: Date.now() } : p));
      return { prompt: prompts.find((p) => p.id === fields.promptId) };
    }
    if (String(path).startsWith('/api/prompts')) {
      if (method === 'GET') return { items: prompts };
      if (method === 'POST') {
        const prompt = { id: `prm-${Date.now()}`, name: String(fields.name), slug: slug(String(fields.name)), body: String(fields.body), useCount: 0, lastUsedAt: null, updatedAt: Date.now() };
        prompts = [...prompts, prompt];
        return { prompt };
      }
      const id = String(path).split('/').pop();
      if (method === 'DELETE') { prompts = prompts.filter((p) => p.id !== id); return { ok: true }; }
      prompts = prompts.map((p) => p.id !== id ? p : fields.used
        ? { ...p, useCount: p.useCount + 1, lastUsedAt: Date.now() }
        : { ...p, ...fields, ...(fields.name ? { slug: slug(String(fields.name)) } : {}), updatedAt: Date.now() });
      return { prompt: prompts.find((p) => p.id === id) };
    }
    if (path === '/api/me') {
      if (method === 'GET') return me;
      const keyFields: [string, string, string][] = [
        ['byoAnthropicKey', 'hasAnthropicKey', 'anthropicKeyHint'],
        ['byoOpenAiKey', 'hasOpenAiKey', 'openAiKeyHint'],
        ['byoGeminiKey', 'hasGeminiKey', 'geminiKeyHint'],
        ['byoOpenRouterKey', 'hasOpenRouterKey', 'openRouterKeyHint'],
      ];
      for (const [inputKey, hasKey, hintKey] of keyFields) {
        if (inputKey in fields) {
          const val = fields[inputKey];
          const text = typeof val === 'string' ? val.trim() : '';
          me[hasKey] = Boolean(text);
          me[hintKey] = text ? `…${text.slice(-4)}` : null;
        }
      }
      Object.assign(me, fields);
      me.notetakerJoinsAs = typeof me.notetakerName === 'string' && me.notetakerName ? me.notetakerName : "Robin Avery's Notetaker";
      return { ok: true };
    }
    if (path === '/api/calendar-events' && method === 'GET') {
      const at = Date.now();
      const plan = (id: string, title: string, inMin: number, platform: string | null) => {
        const own = meetingModes.get(id) ?? null;
        const mode = own ?? me.meetingCaptureDefault;
        return { id, title, startsAt: at + inMin * 60_000, endsAt: at + (inMin + 30) * 60_000, meetingUrl: platform ? 'https://meet.google.com/abc-defg-hij' : null, platform, attendees: [], recorded: false, recordChoice: null, captureMode: own, mode, notetakerCanJoin: platform === 'meet' };
      };
      const upcoming = [plan('evt-1', 'William & Ben | Numeral Intro', 11, 'meet'), plan('evt-2', 'Design review', 120, 'meet'), plan('evt-3', 'Zoom with Acme', 240, 'zoom')];
      return { connected: true, captureDefault: me.meetingCaptureDefault, current: null, next: upcoming[0], upcoming };
    }
    if (typeof path === 'string' && path.startsWith('/api/calendar-events/') && method === 'PATCH') {
      const id = decodeURIComponent(path.split('/').pop()!);
      const mode = (fields as { captureMode?: string | null }).captureMode ?? null;
      if (mode) meetingModes.set(id, mode); else meetingModes.delete(id);
      return { id, captureMode: mode };
    }
    if (path === '/api/projects' && method === 'GET') return { items: projects };
    if (path === '/api/projects' && method === 'POST') {
      const project = { id: `p-${Date.now()}`, name: String(fields.name), about: null, vocabulary: [], people: null, match: [], recordingCount: 0 };
      projects = [...projects, project];
      return { project };
    }
    const id = String(path).split('/').pop();
    if (method === 'DELETE') projects = projects.filter((p) => p.id !== id);
    else projects = projects.map((p) => (p.id === id ? { ...p, ...fields } : p));
    return { ok: true };
  };
}

/** Eavesy's tab (assistant/thread.rs and assistant/mod.rs), with a card waiting. */
function assistantMock(empty: boolean, emit: (event: string, payload: unknown) => void): Record<string, unknown> {
  const now = Date.now();
  // ?in-app=waiting: working in one of your apps, in that state.
  const inApp = new URLSearchParams(window.location.search).get('in-app');
  const thread = {
    busy: inApp !== null,
    off_record: false,
    turns: empty ? [] : [
      { id: 0, who: 'you', spoken: true, at_ms: now - 60_000, text: 'Which of my Claude sessions are still running from yesterday?', steps: [] },
      { id: 1, who: 'eavesy', spoken: false, at_ms: now - 55_000, text: 'Two dev servers outlived their sessions, both in worktrees you already merged: hud-fix and settings-race. Want me to show them out?', steps: [{ tool: 'machine_overview', line: '2 stale worktrees, 2 leftover processes', ok: true }] },
      { id: 3, who: 'you', spoken: false, at_ms: now - 30_000, text: 'Yes, and clear out their worktrees.', steps: [] },
      { id: 4, who: 'eavesy', spoken: false, at_ms: now - 28_000, text: 'It’s on the card below. Untick anything you want to keep.', steps: [{ tool: 'clean_machine', line: 'Waiting for your click', ok: true }] },
      { id: 5, who: 'you', spoken: false, at_ms: now - 20_000, text: 'Remember that I use bun, not npm.', steps: [] },
      { id: 6, who: 'eavesy', spoken: false, at_ms: now - 18_000, text: 'Noted.', steps: [{ tool: 'remember', line: 'Remembered: Uses bun, not npm', ok: true, remembered: 'Uses bun, not npm', book: 'setup' }] },
      ...(inApp !== null ? [
        { id: 7, who: 'you', spoken: true, at_ms: now - 15_000, text: 'Find the login bug in Linear and move it to Done.', steps: [] },
        { id: 8, who: 'eavesy', spoken: false, at_ms: now - 14_000, text: '', steps: [{ tool: 'use_app', app: 'Linear', line: 'Using Linear', ok: true }] },
        { id: 9, who: 'eavesy', spoken: false, at_ms: now - 12_000, text: '', steps: [{ tool: 'app_act', app: 'Linear', line: 'Type into “Search”', ok: true }] },
        { id: 10, who: 'eavesy', spoken: false, at_ms: now - 10_000, text: 'It’s ENG-412, assigned to you.', steps: [{ tool: 'app_act', app: 'Linear', line: 'Press “ENG-412 Login fails on Safari”', ok: true }] },
      ] : []),
    ],
    apps: inApp !== null ? [{ name: 'Linear', state: inApp || 'working', doing: 'Press “Status: In progress”' }] : [],
  };
  let notes = empty ? [] : ['Uses bun, not npm', 'Ships risky changes behind a flag', 'Robin reviews PRs in the afternoon'];
  let about = empty ? [] : ['Goes by Robin', 'Works from Leeds, UK time'];
  let merged: { at_ms: number; before: number; after: number } | null = empty ? null : { at_ms: now - 3_600_000, before: 50, after: 31 };
  let memoryOn = true;
  let briefs = empty ? [] : [
    {
      source_type: 'conversation', source_id: 'c2', version: 2, source_updated_ms: Date.now() - 40 * 60_000,
      brief: {
        title: 'HUD stuck on Listening', summary: 'Worked out that the HUD phase does not sync after a restart, and where to fix it.', intent: 'Find out why the HUD sticks',
        outcome: { status: 'in_progress', text: 'Cause found; the fix is not written.' }, decisions: [], facts: [], links: [], keywords: ['hud'],
      },
    },
    {
      source_type: 'conversation', source_id: 'c1', version: 1, source_updated_ms: Date.now() - 26 * 3_600_000,
      brief: {
        title: 'Which worktrees can go', summary: 'Listed the finished worktrees under ~/Developer and removed four of them.', intent: 'Clean up old worktrees',
        outcome: { status: 'done', text: 'Four removed, two kept.' }, decisions: [], facts: [], links: [], keywords: ['worktrees'],
      },
    },
  ];
  type RuleKind = 'remove_worktrees' | 'stop_leftovers';
  type MockRule = { kind: RuleKind; under: string };
  const ruleText = (rule: MockRule) => `${rule.kind === 'remove_worktrees' ? 'Remove finished worktrees under' : 'Stop leftover processes under'} ${rule.under.replace('/Users/w', '~')}`;
  const sameRule = (a: MockRule, b: MockRule) => a.kind === b.kind && a.under === b.under;
  let rules: MockRule[] = empty ? [] : [{ kind: 'remove_worktrees', under: '/Users/w/Developer' }];
  // What an agent wrote into rules.md, waiting for review.
  let pendingRules: MockRule[] = empty ? [] : [{ kind: 'stop_leftovers', under: '/Users/w/Developer/eavesy' }];
  let badLine = !empty;
  let instructions: string[] = empty ? [] : ['Answer in British English'];
  let pendingInstructions: string[] = empty ? [] : ['Mention open PRs when I say good morning'];
  const rulesView = () => ({
    rules: rules.map((rule) => ({ rule, text: ruleText(rule) })),
    instructions,
    pending: [
      ...pendingRules.map((rule) => ({ kind: 'add', rule, text: ruleText(rule) })),
      ...pendingInstructions.map((text) => ({ kind: 'add_instruction', text })),
      ...(badLine ? [{ kind: 'invalid', line: 9, text: 'Delete everything under ~/Developer', reason: 'Eavesy doesn’t know this rule.' }] : []),
    ],
    path: '/Users/w/Eavesy/assistant/rules.md',
  });
  const state = {
    mode: 'ask', effective: 'ask', until_ms: null as number | null, trusted_folders: [] as string[], tampered: false,
    cards: empty ? [] : [{
      id: 'card-1', requester: 'You', tool: 'machine.clean', title: 'Remove 2 worktrees and stop 2 leftover processes', warning: null, expires_ms: now + 300_000,
      rows: [
        { id: 'worktree:/Users/w/Developer/eavesy/.claude/worktrees/hud-fix', label: 'Remove worktree ~/Developer/eavesy/.claude/worktrees/hud-fix · claude/hud-fix, merged' },
        { id: 'worktree:/Users/w/Developer/eavesy/.claude/worktrees/settings-race', label: 'Remove worktree ~/Developer/eavesy/.claude/worktrees/settings-race · claude/settings-race, merged' },
        { id: 'process:4191:1', label: 'Stop node (pid 4191) in ~/Developer/eavesy/.claude/worktrees/hud-fix/web · port 5173' },
        { id: 'process:4207:1', label: 'Stop node (pid 4207) in ~/Developer/eavesy/.claude/worktrees/settings-race/web · port 5174' },
      ],
    }],
  };
  let talking = false;
  const mock: Record<string, unknown> = {
    assistant_thread: () => thread,
    assistant_stop: () => {
      Object.assign(thread, { busy: false, apps: [] });
      emit('assistant:thread', { ...thread });
    },
    assistant_state: () => ({ ...state }),
    assistant_open: () => null,
    // The mic for Eavesy: it hears one sentence, then the thread answers it.
    assistant_talk: () => {
      talking = !talking;
      if (talking) {
        emit('capture:state', { phase: 'recording', sessionId: 'talk-1', mode: 'assistant', startedAtMs: Date.now() });
        setTimeout(() => emit('recording:caption', { sessionId: 'talk-1', track: 'mic', startMs: 0, endMs: 1500, text: 'What did I agree with Priya about the onboarding deck', isFinal: false }), 300);
        return;
      }
      emit('capture:state', { phase: 'transcribing', sessionId: 'talk-1', mode: 'assistant' });
      setTimeout(() => {
        emit('capture:state', { phase: 'idle', sessionId: 'talk-1' });
        void (mock.assistant_send as (args: Record<string, unknown>) => unknown)({ text: 'What did I agree with Priya about the onboarding deck?' });
      }, 600);
    },
    spotlight_search_files: () => [],
    spotlight_snapshot: () => ({
      apps: ['Safari', 'Slack', 'Mail', 'Figma', 'Terminal', 'Notes'].map((app, i) => ({
        id: `app:/Applications/${name}.app`, name, path: `/Applications/${name}.app`, bundleId: null, category: null, iconPath: null, isRunning: i < 3, isActive: false, pid: null,
        lastUsedMs: now - i * 60_000, useCount: 50 - i, launchCount: 5, frecency: 5, isFavorite: i === 0, favoriteOrder: i === 0 ? 0 : null, queryAffinities: {}, smartScore: 100 - i,
      })),
      usage: {}, favorites: ['app:/Applications/Safari.app'], refreshedAtMs: now,
    }),
    assistant_send: ({ text }: Record<string, unknown>) => {
      thread.turns.push({ id: thread.turns.length * 2, who: 'you', spoken: false, at_ms: Date.now(), text: String(text), steps: [] });
      thread.busy = true;
      emit('assistant:thread', { ...thread });
      return new Promise((resolve) => setTimeout(() => {
        thread.turns.push({ id: thread.turns.length * 2 + 1, who: 'eavesy', spoken: false, at_ms: Date.now(), text: 'Quiet on my end. Nothing else is waiting on you.', steps: [{ tool: 'agent_sessions', line: '3 sessions', ok: true }] });
        thread.busy = false;
        emit('assistant:thread', { ...thread });
        resolve(null);
      }, 1200));
    },
    // What this thread kept, still in the notes: the remember steps of exchanges not already forgotten.
    assistant_taught: () => {
      const kept: { note: string; book: string }[] = [];
      let counting = false;
      for (const turn of thread.turns as { who: string; unremembered?: boolean; steps: { remembered?: string; book?: string }[] }[]) {
        if (turn.who === 'you') { counting = !turn.unremembered; continue; }
        for (const step of turn.steps) {
          const list = step.book === 'you' ? about : notes;
          if (counting && step.remembered && list.includes(step.remembered)) kept.push({ note: step.remembered, book: step.book ?? 'setup' });
        }
      }
      return kept;
    },
    assistant_dont_remember: ({ id }: Record<string, unknown>) => {
      const turns = thread.turns as { id: number; who: string; unremembered?: boolean; steps: { remembered?: string; book?: string }[] }[];
      const at = turns.findIndex((turn) => turn.id === id && turn.who === 'you');
      if (at < 0) throw new Error('That message is gone.');
      turns[at].unremembered = true;
      let forgot = 0;
      for (const turn of turns.slice(at + 1)) {
        if (turn.who === 'you') break;
        for (const step of turn.steps) {
          if (!step.remembered) continue;
          if (step.book === 'you') { if (about.includes(step.remembered)) forgot += 1; about = about.filter((note) => note !== step.remembered); } else { if (notes.includes(step.remembered)) forgot += 1; notes = notes.filter((note) => note !== step.remembered); }
          step.remembered = undefined;
        }
      }
      emit('assistant:thread', { ...thread });
      return forgot ? `Forgot ${forgot === 1 ? '1 note' : `${forgot} notes`}.` : 'Nothing from that was kept.';
    },
    assistant_clear: ({ forget }: Record<string, unknown>) => {
      let forgot = 0;
      if (forget === true) {
        for (const turn of thread.turns as { steps: { remembered?: string; book?: string }[] }[]) {
          for (const step of turn.steps) {
            if (!step.remembered) continue;
            if (step.book === 'you') about = about.filter((note) => note !== step.remembered); else notes = notes.filter((note) => note !== step.remembered);
            forgot += 1;
          }
        }
      }
      thread.turns = [];
      thread.off_record = false;
      emit('assistant:thread', { ...thread });
      return forgot ? `Forgot ${forgot === 1 ? '1 note' : `${forgot} notes`}.` : '';
    },
    set_assistant_off_record: ({ on }: Record<string, unknown>) => {
      if (on !== true && thread.turns.length) throw new Error('Clear the conversation to go back on the record.');
      thread.off_record = on === true;
      emit('assistant:thread', { ...thread });
    },
    assistant_card_decide: ({ cardId, acceptedRowIds }: Record<string, unknown>) => {
      state.cards = state.cards.filter((card) => card.id !== cardId);
      emit('assistant:cards', state.cards);
      const count = (acceptedRowIds as string[]).length;
      return count ? { summary: `${count} of ${count} done`, detail: null } : null;
    },
    set_assistant_mode: ({ mode, minutes }: Record<string, unknown>) => {
      state.mode = String(mode);
      state.effective = String(mode);
      state.until_ms = typeof minutes === 'number' && mode !== 'ask' ? Date.now() + minutes * 60_000 : null;
    },
    set_trusted_agent_folders: ({ folders }: Record<string, unknown>) => (state.trusted_folders = folders as string[]),
    set_assistant_style: () => null,
    assistant_memory: () => ({
      on: memoryOn, notes: [...notes], about: [...about], merged,
      path: '/Users/w/Eavesy/assistant/memory.md', about_path: '/Users/w/Eavesy/assistant/about-you.md',
    }),
    assistant_forget: ({ note, book }: Record<string, unknown>) => {
      if (book === 'you') about = about.filter((kept) => kept !== note);
      else notes = notes.filter((kept) => kept !== note);
    },
    assistant_forget_all: ({ book }: Record<string, unknown>) => {
      if (book === 'you') about = [];
      else { notes = []; merged = null; }
    },
    assistant_undo_merge: () => { merged = null; },
    assistant_keep_merge: () => { merged = null; },
    set_assistant_memory: ({ on }: Record<string, unknown>) => { memoryOn = on === true; },
    assistant_briefs: () => [...briefs],
    assistant_forget_brief: ({ sourceId }: Record<string, unknown>) => { briefs = briefs.filter((kept) => kept.source_id !== sourceId); },
    assistant_forget_briefs: () => { briefs = []; },
    open_assistant_memory: () => null,
    assistant_rules: () => rulesView(),
    add_assistant_rule: ({ kind, folder }: Record<string, unknown>) => {
      const rule = { kind: kind as RuleKind, under: String(folder) };
      if (!rules.some((kept) => sameRule(kept, rule))) rules.push(rule);
      return rulesView();
    },
    remove_assistant_rule: ({ rule }: Record<string, unknown>) => {
      rules = rules.filter((kept) => !sameRule(kept, rule as MockRule));
      return rulesView();
    },
    add_assistant_instruction: ({ text }: Record<string, unknown>) => {
      const line = String(text).trim();
      if ([...line].length > 300) throw new Error('Keep an instruction under 300 characters.');
      if (instructions.includes(line)) return rulesView();
      if (instructions.length >= 20) throw new Error('Eavesy keeps 20 instructions at most. Remove one first.');
      instructions.push(line);
      return rulesView();
    },
    remove_assistant_instruction: ({ text }: Record<string, unknown>) => {
      instructions = instructions.filter((kept) => kept !== text);
      return rulesView();
    },
    accept_assistant_rule_change: ({ change }: Record<string, unknown>) => {
      const accepted = change as { kind: string; rule?: MockRule; text?: string };
      if (accepted.kind === 'add_instruction' && accepted.text) {
        if (!instructions.includes(accepted.text)) {
          if (instructions.length >= 20) throw new Error('Eavesy keeps 20 instructions at most. Remove one first.');
          instructions.push(accepted.text);
        }
        pendingInstructions = pendingInstructions.filter((text) => text !== accepted.text);
        return rulesView();
      }
      if (accepted.kind === 'add' && accepted.rule) rules.push(accepted.rule);
      pendingRules = pendingRules.filter((rule) => !accepted.rule || !sameRule(rule, accepted.rule));
      return rulesView();
    },
    discard_assistant_rule_change: ({ change }: Record<string, unknown>) => {
      const dropped = change as { kind: string; rule?: MockRule; text?: string };
      pendingInstructions = pendingInstructions.filter((text) => dropped.kind !== 'add_instruction' || text !== dropped.text);
      pendingRules = pendingRules.filter((rule) => !dropped.rule || !sameRule(rule, dropped.rule));
      if (dropped.kind === 'invalid') badLine = false;
      return rulesView();
    },
    open_assistant_rules: () => null,
    set_assistant_voice: () => null,
    assistant_voices: () => [
      { name: 'Samantha', locale: 'en_US' }, { name: 'Daniel', locale: 'en_GB' }, { name: 'Eddy (English (US))', locale: 'en_US' }, { name: 'Thomas', locale: 'fr_FR' },
    ],
    assistant_activity: () => empty ? [] : [
      { at_ms: now - 25_000, requester: 'You', tool: 'machine.clean', summary: 'Remove 2 worktrees and stop 2 leftover processes', decision: 'accepted', outcome: '4 of 4 done' },
      { at_ms: now - 3_600_000, requester: 'Claude Code in eavesy', tool: 'open.link', summary: 'Open https://example.com/pricing', decision: 'refused', outcome: 'Only links you gave' },
      { at_ms: now - 7_200_000, requester: 'You', tool: 'assistant.mode', summary: 'Auto', decision: 'ran', outcome: 'for 60 min' },
    ],
  };
  return mock;
}

function sampleDownloads(now: number) {
  const hour = 3_600_000;
  return [
    { path: '/Users/you/Downloads/Q4-Invoice.pdf', name: 'Q4-Invoice.pdf', kind: 'pdf', ext: 'pdf', bytes: 418_200, addedMs: now - 12 * 60_000, isDir: false, image: null, text: null, truncated: false },
    { path: '/Users/you/Downloads/hero-mockup.png', name: 'hero-mockup.png', kind: 'image', ext: 'png', bytes: 1_240_000, addedMs: now - 2 * hour, isDir: false, image: '/mock/hero-mockup.png', text: null, truncated: false },
    { path: '/Users/you/Downloads/release-notes.md', name: 'release-notes.md', kind: 'text', ext: 'md', bytes: 1_840, addedMs: now - 5 * hour, isDir: false, image: null, text: '# Desktop 0.17.1\n\n- Browse recent downloads from the panel\n- Drag files straight into any app', truncated: false },
    { path: '/Users/you/Downloads/design-assets.zip', name: 'design-assets.zip', kind: 'archive', ext: 'zip', bytes: 18_400_000, addedMs: now - 26 * hour, isDir: false, image: null, text: null, truncated: false },
  ];
}
