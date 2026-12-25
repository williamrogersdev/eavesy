import { StrictMode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RotateCcw, SquareArrowOutUpRight, Volume2 } from 'lucide-react';
import { ON_LINUX } from '@/lib/launcher/platform';
import { errMsg } from '@/lib/desktop/errors';
import { RequestCard, type Request } from './agent-request';
import { cardField, giveKeysBack, setTyping } from './card-keys';
import { nameOf, titleOf } from './card-name';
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

interface State { items: Item[]; saying: Saying | null }

const preview = !(window as unknown as { __TAURI__?: unknown }).__TAURI__;
const NO_ORIGIN: Origin = { cwd: null, branch: null, app: null };
const PREVIEW: State = preview ? {
  items: [
    { id: 1, session_id: 'a', name: 'eavesy', kind: 'question', summary: 'wants to know whether to ship the HUD fix behind a flag', suggestion: 'No flag. Ship it and open a PR.', message: 'The HUD fix is ready and tests pass. Should I put it behind a flag or ship it directly?', held: true, draft: null, typing: false, declined: false, origin: { cwd: '~/Developer/eavesy/.claude/worktrees/fix-hud-0971e9', branch: 'claude/fix-hud-0971e9', app: 'iTerm' } },
    { id: 2, session_id: 'b', name: 'repackify', kind: 'approval', summary: 'needs approval to run a command', suggestion: null, message: null, held: false, draft: null, typing: false, declined: false, origin: { cwd: '~/Developer/repackify', branch: 'main', app: 'Ghostty' } },
    { id: 3, session_id: 'c', name: 'docs', kind: 'finished', summary: 'finished: Rewrote the setup guide.', suggestion: null, message: null, held: false, draft: null, typing: false, declined: false, origin: { cwd: '~/Developer/docs', branch: 'rewrite-setup', app: 'VS Code' } },
    { id: 4, session_id: 'd', name: 'eavesy on api keys', kind: 'finished', summary: 'finished: Merged the REST API PR.', suggestion: null, message: null, held: false, draft: null, typing: false, declined: false, origin: { cwd: '~/Developer/eavesy/.claude/worktrees/api-keys', branch: 'claude/api-keys', app: 'Claude' } },
  ],
  saying: { token: 1, line: '2 sessions need you. First, eavesy: wants to know whether to ship the HUD fix behind a flag. I’d say: No flag. Ship it and open a PR. Send that?', covers: [1], pending: false },
} : { items: [], saying: null };
// `?show=permission|codex|question|questions` previews a request at the front.
const SHOW = preview ? new URLSearchParams(location.search).get('show') : null;
if (SHOW) {
  const flag = { question: 'Should the HUD fix go behind a flag?', header: 'Rollout', multiSelect: false, options: [{ label: 'No flag', description: 'Ship it to everyone in the next release' }, { label: 'Behind a flag', description: 'Turn it on for yourself first' }] };
  const areas = { question: 'Which tests should I run?', header: 'Tests', multiSelect: true, options: [{ label: 'Web', description: 'bun test src' }, { label: 'Desktop', description: 'cargo test' }, { label: 'Mobile', description: '' }] };
  const base = { tool: 'AskUserQuestion', detail: '', note: null, cut: false, rules: [], questions: [] };
  const request: Request = SHOW === 'codex'
    ? { ...base, tool: 'Bash', summary: 'wants to run a command outside its sandbox', detail: 'git push origin fix-hud\n\nsandbox_permissions: "require_escalated"', note: 'Push the branch so CI can run?' }
    : SHOW === 'permission'
    ? { ...base, tool: 'Bash', summary: 'wants to run a command', detail: 'bunx wrangler d1 migrations apply eavesy --remote \\\n  && bun run deploy', note: 'Apply the pending migrations and deploy', rules: ['Bash(bunx wrangler d1 migrations apply *) in this project'] }
    : { ...base, summary: flag.question, questions: SHOW === 'questions' ? [flag, areas] : [flag] };
  const line = `eavesy: ${request.summary}${/[?!]$/.test(request.summary) ? '' : '.'}`;
  PREVIEW.items[0] = { ...PREVIEW.items[0], kind: request.questions.length ? 'question' : 'approval', summary: request.summary, suggestion: null, message: null, request, origin: { ...PREVIEW.items[0].origin, agent: SHOW === 'codex' ? 'codex' : 'claude' } };
  PREVIEW.saying = { token: 1, line, covers: [1], pending: false };
}
// The real card floats over any app; preview it over a dark desktop so a card
// that forgot its own background shows up here too.
if (preview) document.body.style.background = new URLSearchParams(location.search).get('bg') ?? '#2b2f36';

const KIND_LABEL: Record<Kind, string> = { approval: 'Needs approval', question: 'Asks you', finished: 'Finished' };

/** What the reply box starts from: what you dictated, or Eavesy's suggestion. */
const given = (item: Item | null) => item?.draft ?? item?.suggestion ?? '';

/** A line without its closing full stop, which only the spoken one has (queue.rs `speech`). */
const plain = (line: string) => line.trim().replace(/\.+$/, '');

/** “claude/fix-hud · iTerm”, after the name. The folder shows only when there's no branch; the tooltip has it all. */
function Where({ item }: { item: Item }) {
  const { cwd, branch, app } = item.origin ?? NO_ORIGIN;
  return (
    <span className="ag-where" title={[cwd, branch && `on ${branch}`, app && `in ${app}`].filter(Boolean).join(' ') || undefined}>
      {/* A path is cut from the left, so its end stays: “…/worktrees/fix-hud”. */}
      {branch ? <span className="ag-where-branch">{branch}</span> : cwd && <span className="ag-where-path"><bdi>{cwd}</bdi></span>}
      {app && <span className="ag-where-app">{app}</span>}
    </span>
  );
}

/** Eavesy said this, or is about to. */
const Spoken = ({ pending }: { pending: boolean }) =>
  <Volume2 className="ag-spoken" size={12} strokeWidth={1.75} data-pending={pending || undefined} aria-label={pending ? 'About to say this' : 'Said this'} />;

/**
 * The reply card: the session at the front of the queue, which session it is
 * (its name, branch and app), what it needs, and the reply Eavesy suggests. The
 * line Eavesy reads aloud is made of those, so it's written out only when it
 * says something else. Eavesy speaks only once this card is drawn
 * (`agents_rendered`). Send goes into that session
 * through its waiting hook; nothing is sent until you press it or say “send it”.
 * A tool it asks to use, or a multiple-choice question, is answered by RequestCard.
 */
function Agents() {
  const [state, setState] = useState<State>(PREVIEW);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
    if (candidate && Array.isArray(candidate.items)) setState({ items: candidate.items, saying: candidate.saying ?? null });
  };
  useEffect(() => { void invoke('agents_state').then(take); }, []);
  useEvent('agents:state', take);

  // A new session at the front starts from its own suggestion; a reply you
  // dictated replaces what's in the box.
  useEffect(() => {
    if (head?.id === shownId.current && (head?.draft ?? null) === shownDraft.current) return;
    shownId.current = head?.id ?? null;
    shownDraft.current = head?.draft ?? null;
    // Something more urgent may have come in front while you were typing.
    for (const id of typed.current.keys()) if (!items.some((item) => item.id === id)) typed.current.delete(id);
    const mine = head && typed.current.get(head.id);
    setDraft(mine && mine.over === given(head) ? mine.text : given(head));
    setNote(null);
  }, [head?.id, head?.suggestion, head?.draft]);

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
    const left = () => { if (untouched.current !== null) setTyping(untouched.current, false); };
    window.addEventListener('blur', left);
    return () => window.removeEventListener('blur', left);
  }, []);
  const report = () => {
    // The card's 6px margin on each side is part of the window.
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
  const canReply = !request && head.kind !== 'approval' && (!remote || head.held);
  const others = items.slice(1);
  // A request needs the room to be read. A last one shows itself, rather than “and 1 more”.
  const room = request ? 2 : 5;
  const listed = others.length === room + 1 ? others.length : room;
  const heard = saying && saying.covers.includes(head.id) ? saying : null;
  // “First, eavesy: wants to run a command. I’d say: …” is the title and the reply, both already here.
  const repeats = !!heard && !!head.summary && heard.line.includes(plain(head.summary));
  const title = titleOf(head, agent, remote);
  // A line about the others is only written out when it covers one that isn't listed.
  const alsoHeard = saying && !heard && saying.covers.some((id) => others.slice(listed).some((item) => item.id === id)) ? saying : null;

  const send = () => {
    setBusy(true);
    setNote(null);
    const sent = remote
      ? invoke('agents_answer', { id: head.id, text: draft })
      : invoke('agents_send', { id: head.id, sessionId: head.session_id, text: draft });
    void sent
      .then((how) => { if (how === 'copied') setNote('This session stopped waiting, so your reply is copied. Paste it into the session.'); })
      .catch((error: unknown) => setNote(errMsg(error, 'Couldn’t send that reply.')))
      .finally(() => setBusy(false));
  };
  const open = (item: Item) => {
    void invoke('agents_open', { id: item.id }).catch((error: unknown) => setNote(errMsg(error, 'Couldn’t open that session.')));
  };

  return (
    <div ref={card} className="launcher-scope ev ag-card" role="dialog" aria-label={`${nameOf(head, items)}: ${KIND_LABEL[head.kind]}`}>
      <div className="ag-head">
        <span className="ag-dot" data-kind={head.kind} aria-hidden />
        <span className="ag-name" title={nameOf(head, items)}>{nameOf(head, items)}</span>
        <Where item={head} />
        <button type="button" className="ag-icon" title="Say it again" aria-label="Say it again" onClick={() => void invoke('agents_repeat')}><RotateCcw size={13} strokeWidth={1.75} /></button>
        {head.origin?.app && (request || canReply) && (
          <button type="button" className="ag-icon" title={`Go to this session in ${head.origin.app}`} aria-label={`Go to this session in ${head.origin.app}`} onClick={() => open(head)}><SquareArrowOutUpRight size={13} strokeWidth={1.75} /></button>
        )}
      </div>
      {/* A question says itself, above its choices. */}
      <p className={request?.questions.length ? 'ag-note' : 'ag-summary'}>{title}{heard && repeats && <Spoken pending={heard.pending} />}</p>
      {head.message && <p className="ag-message" title={head.message}>{head.message}</p>}
      {heard && !repeats && (
        <p className="ag-heard" data-pending={heard.pending || undefined}>
          <Volume2 size={12} strokeWidth={1.75} aria-label={heard.pending ? 'About to say' : 'Said'} />
          <span>“{heard.line}”</span>
        </p>
      )}
      {canReply ? (
        <textarea
          className="ag-reply"
          value={draft}
          placeholder={remote ? `Your answer to ${head.name}` : `Your reply to ${agent}`}
          rows={3}
          maxLength={20000}
          {...cardField(head.id, draft === given(head))}
          onChange={(event) => {
            setDraft(event.target.value);
            // You may have come back to a field you'd left as it was.
            if (untouched.current === head.id) setTyping(head.id, true);
            typed.current.set(head.id, { over: given(head), text: event.target.value });
          }}
          onKeyDown={(event) => { if (event.key === 'Escape') event.currentTarget.blur(); if (event.key === 'Enter' && (event.metaKey || (ON_LINUX && event.ctrlKey)) && draft.trim()) send(); }}
        />
      ) : head.kind === 'approval' && !request ? (
        <p className="ag-note">Answer it in {head.origin?.app ?? agent}.</p>
      ) : null}
      {remote && canReply && <p className="ag-note">Your answer goes back to {head.name} as text. It never approves anything.</p>}
      {canReply && head.draft && !head.typing && !head.declined && !note && <p className="ag-note">Say “send it” to send this, or say something else to change it.</p>}
      {note && <p className="ag-note">{note}</p>}
      {request && <RequestCard key={head.id} id={head.id} sessionId={head.session_id} agent={agent} app={head.origin?.app ?? agent} request={request} draft={head.draft} sendable={!!head.draft && !head.typing && !head.declined} />}
      {!request && <div className="ag-actions">
        <button type="button" className="ag-btn" data-quiet title={head.held && !remote ? `Take it off this card. ${agent} stops and waits in ${head.origin?.app ?? 'its window'}.` : undefined} onClick={() => void invoke('agents_dismiss', { id: head.id })}>Dismiss</button>
        {head.kind !== 'finished' && <button type="button" className="ag-btn" data-quiet onClick={() => void invoke('agents_later', { id: head.id })}>Later</button>}
        <span className="ag-gap" />
        {canReply && (
          <button type="button" className="ag-btn" data-primary disabled={busy || !draft.trim()} onClick={send} title={remote ? `Send to ${head.name} (⌘↩)` : head.held ? `Send to ${agent} (⌘↩)` : 'Copy your reply (⌘↩)'}>
            {head.held || remote ? 'Send' : 'Copy'}
          </button>
        )}
        {!canReply && head.origin?.app && <button type="button" className="ag-btn" data-primary={head.kind === 'approval' || undefined} onClick={() => open(head)}>Go to {head.origin.app}</button>}
      </div>}
      {others.length > 0 && (
        <div className="ag-others">
          <p className="ag-others-title">{others.length === 1 ? '1 more session' : `${others.length} more sessions`}</p>
          {alsoHeard && (
            <p className="ag-heard">
              <Volume2 size={12} strokeWidth={1.75} aria-label="Said" />
              <span>“{alsoHeard.line}”</span>
            </p>
          )}
          <ul>
            {others.slice(0, listed).map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="ag-other"
                  disabled={!item.origin?.app}
                  title={[item.origin?.cwd, item.origin?.branch && `on ${item.origin.branch}`, item.origin?.app && `Click to go to it in ${item.origin.app}`].filter(Boolean).join(' ')}
                  onClick={() => open(item)}
                >
                  <span className="ag-dot" data-kind={item.kind} aria-label={KIND_LABEL[item.kind]} />
                  <span className="ag-other-name">{nameOf(item, items)}</span>
                  <span className="ag-other-summary">{item.summary}</span>
                  {saying?.covers.includes(item.id) && <Spoken pending={saying.pending} />}
                  {item.origin?.app && <span className="ag-other-app">{item.origin.app}</span>}
                </button>
              </li>
            ))}
          </ul>
          {others.length > listed && <p className="ag-note">and {others.length - listed} more</p>}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><Agents /></StrictMode>);
