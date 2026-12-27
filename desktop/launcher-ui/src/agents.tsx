import { StrictMode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MoreHorizontal, Volume2, X } from 'lucide-react';
import { errMsg } from '@/lib/desktop/errors';
import { RequestCard, type Request } from './agent-request';
import { Field, Row, Rows, useArmed } from './bar';
import { giveKeysBack, leftWindow } from './card-keys';
import { laterMoves, nameOf, repeatsCard, titleOf } from './card-name';
import { invoke, useEvent } from './marking';
import './styles.css';

document.documentElement.style.background = 'transparent';
document.body.style.background = 'transparent';

type Kind = 'approval' | 'question' | 'finished';

/** Where a session runs (agents/queue.rs `Origin`). */
interface Origin {
  /** Whose session it is. Absent on a remote agent's message. */
  agent?: 'claude' | 'codex';
  /** Its folder, with `~` for your home folder. */
  cwd: string | null;
  branch: string | null;
  /** The app it runs in, like “iTerm”: clicking the card brings it forward. */
  app: string | null;
}

/** One waiting Claude Code or Codex session, or a remote agent's message (agents/queue.rs `Item`). */
interface Item {
  id: number;
  session_id: string;
  name: string;
  kind: Kind;
  summary: string | null;
  suggestion: string | null;
  message: string | null;
  /** Its hook is waiting, so Send goes straight into the session. */
  held: boolean;
  /** A reply you dictated, read back and waiting for your “send it”. */
  draft: string | null;
  /** You clicked in to type, so voice answers leave it alone. */
  typing: boolean;
  /** You said no to it, so “send it” sends nothing until a new draft. */
  declined: boolean;
  origin: Origin;
  /** What it's asking for, while you can answer that here. */
  request?: Request | null;
}

/** The line Eavesy reads aloud for the card (agents/mod.rs `Saying`). */
interface Saying {
  token: number;
  line: string;
  covers: number[];
  /** Not said yet: Eavesy waits for this card to draw it. */
  pending: boolean;
}

interface State {
  items: Item[];
  saying: Saying | null;
  /** The item you're answering out loud: the mic is open. */
  listening?: number | null;
}

const preview = !(window as unknown as { __TAURI__?: unknown }).__TAURI__;
/** Other sessions listed at once. */
const MOST_OTHERS = 5;
const PREVIEW: State = preview ? {
  items: [
    { id: 1, session_id: 'a', name: 'eavesy', kind: 'question', summary: 'wants to know whether to ship the HUD fix behind a flag', suggestion: 'No flag. Ship it and open a PR.', message: 'The HUD fix is ready and tests pass. Should I put it behind a flag or ship it directly?', held: true, draft: null, typing: false, declined: false, origin: { cwd: '~/Developer/eavesy/.claude/worktrees/fix-hud-0971e9', branch: 'claude/fix-hud-0971e9', app: 'iTerm' } },
    { id: 2, session_id: 'b', name: 'repackify', kind: 'approval', summary: 'needs approval to run a command', suggestion: null, message: null, held: false, draft: null, typing: false, declined: false, origin: { cwd: '~/Developer/repackify', branch: 'main', app: 'Ghostty' } },
    { id: 3, session_id: 'c', name: 'docs', kind: 'finished', summary: 'finished: Rewrote the setup guide.', suggestion: null, message: null, held: false, draft: null, typing: false, declined: false, origin: { cwd: '~/Developer/docs', branch: 'rewrite-setup', app: 'VS Code' } },
    { id: 4, session_id: 'd', name: 'eavesy on api keys', kind: 'finished', summary: 'finished: Merged the REST API PR.', suggestion: null, message: null, held: false, draft: null, typing: false, declined: false, origin: { cwd: '~/Developer/eavesy/.claude/worktrees/api-keys', branch: 'claude/api-keys', app: 'Claude' } },
  ],
  saying: { token: 1, line: '2 sessions need you. First, eavesy: wants to know whether to ship the HUD fix behind a flag. I\'d say: No flag. Ship it and open a PR. Send that?', covers: [1], pending: false },
} : { items: [], saying: null };
// `?show=permission|codex|question|questions|long|finished` previews what's at the front.
const SHOW = preview ? new URLSearchParams(location.search).get('show') : null;
if (SHOW === 'finished') { PREVIEW.items = PREVIEW.items.slice(2); PREVIEW.saying = null; }
else if (SHOW) {
  const flag = { question: 'Should the HUD fix go behind a flag?', header: 'Rollout', multiSelect: false, options: [{ label: 'No flag', description: 'Ship it to everyone in the next release' }, { label: 'Behind a flag', description: 'Turn it on for yourself first' }] };
  const areas = { question: 'Which tests should I run?', header: 'Tests', multiSelect: true, options: [{ label: 'Web', description: 'bun test src' }, { label: 'Desktop', description: 'cargo test' }, { label: 'Mobile', description: '' }] };
  const base = { tool: 'AskUserQuestion', detail: '', note: null, cut: false, rules: [], questions: [] };
  const request: Request = SHOW === 'codex'
    ? { ...base, tool: 'Bash', summary: 'wants to run a command outside its sandbox', detail: 'git push origin fix-hud\n\nsandbox_permissions: "require_escalated"', note: 'Push the branch so CI can run?' }
    : SHOW === 'long'
    ? { ...base, tool: 'Bash', summary: 'wants to run a command', detail: Array.from({ length: 30 }, (_, line) => `echo "step ${line + 1}" >> build.log`).join('\n'), note: null, rules: [] }
    : SHOW === 'permission'
    ? { ...base, tool: 'Bash', summary: 'wants to run a command', detail: 'bunx wrangler d1 migrations apply eavesy --remote \\\n  && bun run deploy', note: 'Apply the pending migrations and deploy', rules: ['Bash(bunx wrangler d1 migrations apply *) in this project'] }
    : { ...base, summary: flag.question, questions: SHOW === 'questions' ? [flag, areas] : [flag] };
  const line = `eavesy: ${request.summary}${/[?!]$/.test(request.summary) ? '' : '.'}`;
  PREVIEW.items[0] = { ...PREVIEW.items[0], kind: request.questions.length ? 'question' : 'approval', summary: request.summary, suggestion: null, message: null, request, origin: { ...PREVIEW.items[0].origin, agent: SHOW === 'codex' ? 'codex' : 'claude' } };
  PREVIEW.saying = { token: 1, line, covers: [1], pending: false };
}
// The real bar floats over any app; preview it over a desktop so a bar that
// forgot its own background shows up here too.
if (preview) document.body.style.background = new URLSearchParams(location.search).get('bg') ?? '#8fb0c4';

const KIND_LABEL: Record<Kind, string> = { approval: 'Needs approval', question: 'Asks you', finished: 'Finished' };

/** What the field starts from: what you dictated. Eavesy's suggestion is a row of its own. */
const given = (item: Item | null) => item?.draft ?? '';

/** Which session this is, in full, for the tooltip. */
const whereOf = ({ origin }: Item) => [origin?.cwd, origin?.branch && `on ${origin.branch}`, origin?.app && `in ${origin.app}`].filter(Boolean).join(' ') || undefined;

/** Eavesy said this, or is about to. */
const Spoken = ({ pending }: { pending: boolean }) =>
  <Volume2 className="ag-spoken" size={13} strokeWidth={1.75} data-pending={pending || undefined} aria-label={pending ? 'About to say this' : 'Said this'} />;

/**
 * The bar, while an agent needs you: who asks, one large sentence, the answers
 * as rows, and a field to say or type your own. Everything else (later, say it
 * again, go to the app, the other sessions) waits behind a button. Eavesy
 * speaks only once the bar is drawn (`agents_rendered`). A reply goes into that
 * session through its waiting hook; nothing is sent until you press it or say
 * “send it”. A tool it asks to use, or a multiple-choice question, is answered
 * by RequestCard.
 */
function Agents() {
  const [state, setState] = useState<State>(PREVIEW);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  const [listOthers, setListOthers] = useState(false);
  const shownId = useRef<number | null>(null);
  const shownDraft = useRef<string | null>(null);
  const untouched = useRef<number | null>(null);
  const typed = useRef(new Map<number, { over: string; text: string }>());
  const card = useRef<HTMLDivElement>(null);
  const { items, saying } = state;
  const head = items[0] ?? null;

  // Anything that isn't a queue snapshot is ignored rather than drawn.
  const take = (next: unknown) => {
    const candidate = next as Partial<State> | null;
    if (candidate && Array.isArray(candidate.items)) setState({ items: candidate.items, saying: candidate.saying ?? null, listening: candidate.listening ?? null });
  };
  useEffect(() => { void invoke('agents_state').then(take); }, []);
  useEvent('agents:state', take);

  // A new session at the front starts empty; a reply you dictated replaces
  // what's in the field.
  useEffect(() => {
    if (head?.id === shownId.current && (head?.draft ?? null) === shownDraft.current) return;
    shownId.current = head?.id ?? null;
    shownDraft.current = head?.draft ?? null;
    // Something more urgent may have come in front while you were typing.
    for (const id of typed.current.keys()) if (!items.some((item) => item.id === id)) typed.current.delete(id);
    const mine = head && typed.current.get(head.id);
    setDraft(mine && mine.over === given(head) ? mine.text : given(head));
    setNote(null);
  }, [head?.id, head?.draft]);
  useEffect(() => { setMore(false); setListOthers(false); }, [head?.id]);
  const armed = useArmed(head?.id ?? null);

  // Tell Eavesy the line is on screen, and how tall the card is: it speaks
  // only after this, so nothing is ever said without the card showing.
  const token = saying?.token ?? 0;
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const headId = head?.id ?? null;
  // What you typed was for this session: the next one doesn't get the keyboard,
  // and a field that goes away while you're in it sends no blur.
  useEffect(() => () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    giveKeysBack(untouched.current);
  }, [headId]);
  // Set after the cleanup above has run, so that still sees the session you were on.
  useEffect(() => { untouched.current = head && draft === given(head) ? head.id : null; });
  // Switching apps leaves the field focused, and WebKit then sends the window a
  // blur but the field no focusout, the one React listens for.
  useEffect(() => {
    const left = () => leftWindow(untouched.current);
    window.addEventListener('blur', left);
    return () => window.removeEventListener('blur', left);
  }, []);
  const report = () => {
    // The bar's 6px margin on each side is part of the window.
    const height = Math.ceil(card.current?.getBoundingClientRect().height ?? 0) + 12;
    void invoke('agents_rendered', { token: tokenRef.current, height });
  };
  useLayoutEffect(() => {
    if (headId === null) return;
    // Two frames: the line has been painted, not just laid out.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(report); });
    return () => cancelAnimationFrame(frame);
  }, [headId, token]);
  // The card fits the window to itself as it grows or shrinks.
  useEffect(() => {
    const node = card.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => report());
    observer.observe(node);
    return () => observer.disconnect();
  }, [headId === null]);

  if (!head) return null;
  // From send_to_human / ask_human on Eavesy's MCP (agents/remote.rs).
  const remote = head.session_id.startsWith('remote:');
  const agent = head.origin?.agent === 'codex' ? 'Codex' : 'Claude';
  const request = head.request ?? null;
  // A finished session that isn't waiting has nothing to send a reply to: go to it instead.
  const canReply = !request && head.kind !== 'approval' && (head.held || (!remote && head.kind === 'question'));
  const others = items.slice(1);
  const heard = saying && saying.covers.includes(head.id) ? saying : null;
  // “First, eavesy: wants to run a command. I’d say: …” is the title and the first row, both already here.
  const suggested = canReply && !head.draft && !head.declined ? head.suggestion : null;
  const repeats = !!heard && repeatsCard(heard.line, head, !!suggested);
  const title = titleOf(head, agent, remote);
  // About the others only: written out, since they're a count until you open them.
  const alsoHeard = saying && !heard ? saying : null;
  const app = head.origin?.app ?? null;

  const send = (text: string) => {
    setBusy(true);
    setNote(null);
    const sent = remote
      ? invoke('agents_answer', { id: head.id, text })
      : invoke('agents_send', { id: head.id, sessionId: head.session_id, text });
    void sent
      .then((how) => { if (how === 'copied') setNote('This session stopped waiting, so your reply is copied. Paste it into the session.'); })
      .catch((error: unknown) => setNote(errMsg(error, 'Couldn’t send that reply.')))
      .finally(() => setBusy(false));
  };
  const open = (item: Item) => {
    void invoke('agents_open', { id: item.id }).catch((error: unknown) => setNote(errMsg(error, 'Couldn’t open that session.')));
  };

  // Bring the app forward while the bar still knows which one it is, then let go of the request.
  const answerThere = () => {
    setNote(null);
    void invoke('agents_open', { id: head.id }).then(
      () => invoke('agents_dismiss', { id: head.id }).catch((error: unknown) => setNote(errMsg(error, `Couldn’t take this off the bar. ${app ?? agent} asks you itself after a minute.`))),
      (error: unknown) => setNote(errMsg(error, `Couldn’t open ${app ?? agent}.`)),
    );
  };
  // Codex asks for itself only once Eavesy lets go (agents/mod.rs `CODEX_HOLD`).
  const go = request && agent === 'Codex' ? answerThere : () => open(head);
  const talk = {
    listening: state.listening === head.id,
    toggle: () => void invoke('agents_talk', { id: head.id }).catch((error: unknown) => setNote(errMsg(error, 'Couldn’t start listening.'))),
  };
  const dismissHint = request
    ? `Take it off the bar. ${agent} asks you in ${app ?? 'its own window'}.`
    : head.held && !remote ? `Take it off the bar. ${agent} stops and waits in ${app ?? 'its window'}.` : 'Dismiss';

  return (
    <div ref={card} className="launcher-scope ev ag-card" role="dialog" aria-label={`${nameOf(head, items)}: ${KIND_LABEL[head.kind]}`}>
      <div className="ag-head">
        <span className="ag-name" title={whereOf(head)}>{nameOf(head, items)}</span>
        {heard && repeats && <Spoken pending={heard.pending} />}
        {others.length > 0 && (
          <button type="button" className="ag-link" aria-expanded={listOthers} onClick={() => setListOthers(!listOthers)}>{others.length} more waiting</button>
        )}
        <span className="ag-gap" />
        <button type="button" className="ag-icon" title="More" aria-label="More" aria-expanded={more} onClick={() => setMore(!more)}><MoreHorizontal size={17} /></button>
        <button type="button" className="ag-icon" title={dismissHint} aria-label="Dismiss" aria-description={dismissHint} onClick={() => void invoke('agents_dismiss', { id: head.id })}><X size={17} /></button>
      </div>
      {more && (
        <div className="ag-more">
          {laterMoves(items) && <button type="button" className="ag-btn" onClick={() => void invoke('agents_later', { id: head.id })}>Later</button>}
          <button type="button" className="ag-btn" onClick={() => void invoke('agents_repeat')}>Say it again</button>
          {app && <button type="button" className="ag-btn" onClick={go}>{request ? 'Answer in' : 'Go to'} {app}</button>}
        </div>
      )}
      {/* A question is its own title. */}
      {!request?.questions.length && <p className="ag-title">{title}</p>}
      {head.message && <p className="ag-message" title={head.message}>{head.message}</p>}
      {heard && !repeats && <p className="ag-heard"><Spoken pending={heard.pending} /><span>{heard.line}</span></p>}
      {request ? (
        <RequestCard key={head.id} id={head.id} sessionId={head.session_id} agent={agent} app={app ?? agent} request={request} draft={head.draft} sendable={!!head.draft && !head.typing && !head.declined} talk={talk} open={go} />
      ) : (
        <>
          {(suggested || (!canReply && app)) && (
            <Rows label="Your answer">
              {suggested && <Row label={suggested} detail={head.held || remote ? 'Send this' : 'Copy this'} disabled={busy || !armed} onPress={() => send(suggested)} />}
              {!canReply && app && <Row label={head.kind === 'approval' ? `Answer in ${app}` : `Go to ${app}`} disabled={!armed} onPress={go} />}
            </Rows>
          )}
          {remote && canReply && <p className="ag-note">Your answer goes back to {head.name} as text. It never approves anything.</p>}
          {canReply && head.draft && !head.typing && !head.declined && !note && <p className="ag-note">Say “send it” to send this, or say something else to change it.</p>}
          {canReply && (
            <Field
              id={head.id}
              label={head.kind === 'finished' ? `Tell ${remote ? head.name : agent} what to do next` : suggested ? 'Or say something else' : 'Say or type your answer'}
              value={draft}
              untouched={draft === given(head)}
              ready={!!draft.trim()}
              busy={busy}
              maxLength={20000}
              copies={!head.held && !remote}
              send={head.held || remote ? 'Send' : 'Copy your reply'}
              onChange={(text) => { setDraft(text); typed.current.set(head.id, { over: given(head), text }); }}
              onSend={() => send(draft)}
              talk={head.kind === 'question' ? talk : undefined}
            />
          )}
        </>
      )}
      {note && <p className="ag-note" role="alert">{note}</p>}
      {alsoHeard && <p className="ag-heard"><Spoken pending={alsoHeard.pending} /><span>{alsoHeard.line}</span></p>}
      {listOthers && others.length > 0 && (
        <ul className="ag-others">
          {others.slice(0, MOST_OTHERS).map((item) => (
            <li key={item.id}>
              <button type="button" className="ag-other" disabled={!item.origin?.app} title={whereOf(item)} onClick={() => open(item)}>
                <b>{nameOf(item, items)}</b>
                <span>{item.summary}</span>
              </button>
            </li>
          ))}
          {others.length > MOST_OTHERS && <li className="ag-note">and {others.length - MOST_OTHERS} more</li>}
        </ul>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><Agents /></StrictMode>);
