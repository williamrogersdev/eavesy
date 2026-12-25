import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errMsg } from '@/lib/desktop/errors';
import { cardField } from './card-keys';
import { invoke } from './marking';

interface Question {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
}

/** What the session is asking for, while its hook waits (agents/request.rs `Request`). */
export interface Request {
  tool: string;
  summary: string;
  /** Exactly what runs. */
  detail: string;
  /** Claude's own words about it. */
  note: string | null;
  /** Too long to show whole, so it can't be allowed here. */
  cut: boolean;
  /** “Always allow” rules, in words. */
  rules: string[];
  questions: Question[];
}

/** agents/request.rs `Decision`. */
type Decision =
  | { allow: { rule: number | null } }
  | { deny: { message: string | null } }
  | { answers: { answers: Record<string, string> } };

/** A request that just slid under the pointer can't be allowed by a click meant for the last one. */
const ARM_MS = 600;

interface Props {
  id: number;
  sessionId: string;
  agent: 'Claude' | 'Codex';
  /** The app the session runs in, or the agent's name. */
  app: string;
  request: Request;
  /** An answer you dictated. */
  draft: string | null;
  /** “Send it” would send that answer. */
  sendable: boolean;
}

/**
 * The part of the reply card that answers the session: allow or deny a tool, or
 * pick answers to its questions. Give it a `key` per item, so nothing typed or
 * picked for one request carries over to the next.
 */
export function RequestCard({ id, sessionId, agent, app, request, draft, sendable }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = (decision: Decision) => {
    setBusy(true);
    setError(null);
    void invoke('agents_decide', { id, sessionId, decision })
      .catch((reason: unknown) => setError(errMsg(reason, `Couldn’t send that. Answer it in ${app}.`)))
      .finally(() => setBusy(false));
  };
  // Bring the app forward while the card still knows which one it is, then let go of the request.
  const answerThere = () => {
    setError(null);
    void invoke('agents_open', { id }).then(
      () => invoke('agents_dismiss', { id }).catch((reason: unknown) => setError(errMsg(reason, `Couldn’t take this off the card. ${app} asks you itself after a minute.`))),
      (reason: unknown) => setError(errMsg(reason, `Couldn’t open ${app}.`)),
    );
  };
  const aside = (
    <>
      {agent === 'Codex' ? (
        // Codex asks for itself only once Eavesy lets go (agents/mod.rs `CODEX_HOLD`).
        <button type="button" className="ag-btn" data-quiet title={`Go to ${app}, where Codex then asks you. It does that by itself after a minute.`} onClick={answerThere}>Answer in {app}</button>
      ) : (
        <button type="button" className="ag-btn" data-quiet title={`Take it off this card. Its prompt stays open in ${app}.`} onClick={() => void invoke('agents_dismiss', { id })}>Dismiss</button>
      )}
      <button type="button" className="ag-btn" data-quiet onClick={() => void invoke('agents_later', { id })}>Later</button>
      <span className="ag-gap" />
    </>
  );
  const Body = request.questions.length > 0 ? Questions : Permission;
  return (
    <>
      <Body id={id} agent={agent} app={app} request={request} draft={draft} sendable={sendable} busy={busy} decide={decide} aside={aside} />
      {error && <p className="ag-note" role="alert">{error}</p>}
    </>
  );
}

/** Whether part of the element is scrolled out of sight. macOS hides scrollbars, so the card says so. */
function useScrolls<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setScrolls(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, scrolls] as const;
}

interface BodyProps {
  id: number;
  agent: string;
  app: string;
  request: Request;
  draft: string | null;
  sendable: boolean;
  busy: boolean;
  decide: (decision: Decision) => void;
  aside: React.ReactNode;
}

function Permission({ id, agent, app, request, busy, decide, aside }: BodyProps) {
  const [why, setWhy] = useState('');
  const [armed, setArmed] = useState(false);
  const [detail, scrolls] = useScrolls<HTMLPreElement>();
  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(timer);
  }, []);
  const deny = () => decide({ deny: { message: why.trim() || null } });

  return (
    <>
      <pre ref={detail} className="ag-detail" tabIndex={0} aria-label={`Exactly what ${agent} wants to do`}>{request.detail}</pre>
      {request.note && <p className="ag-note">{agent} says: {request.note}</p>}
      {request.cut
        ? <p className="ag-note">This is too long to show whole. Read it in {app} to allow it.</p>
        : scrolls && <p className="ag-note">Scroll to see all of it.</p>}
      <input
        className="ag-reply"
        value={why}
        placeholder={`If you deny it, what should ${agent} do instead?`}
        aria-label={`Tell ${agent} why you’re denying it (optional)`}
        maxLength={2000}
        {...cardField(id)}
        onChange={(event) => setWhy(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape') event.currentTarget.blur(); }}
      />
      {!request.cut && request.rules.map((rule, index) => (
        <button key={rule} type="button" className="ag-btn ag-rule" disabled={busy || !armed} onClick={() => decide({ allow: { rule: index } })}>
          <span>Always allow <b>{rule}</b></span>
        </button>
      ))}
      <div className="ag-actions">
        {aside}
        <button type="button" className="ag-btn" disabled={busy} onClick={deny}>Deny</button>
        {!request.cut && (
          <button type="button" className="ag-btn" data-primary disabled={busy || !armed} onClick={() => decide({ allow: { rule: null } })}>
            Allow once
          </button>
        )}
      </div>
    </>
  );
}

function Questions({ id, request, draft, sendable, busy, decide, aside }: BodyProps) {
  const { questions } = request;
  const [list, scrolls] = useScrolls<HTMLDivElement>();
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []));
  const [own, setOwn] = useState<string[]>(() => questions.map(() => ''));
  // Dictated answers only ever go to a single question (request.rs `answers_from`).
  useEffect(() => {
    if (draft === null || questions.length !== 1) return;
    if (!questions[0].multiSelect) setPicked([[]]);
    setOwn([draft]);
    // Only a new dictation fills the box: the questions never change for one request.
  }, [draft]);

  const put = <T,>(list: T[], at: number, value: T) => list.map((old, index) => (index === at ? value : old));
  const pick = (at: number, label: string, on: boolean) => {
    if (questions[at].multiSelect) {
      setPicked((now) => put(now, at, on ? [...now[at], label] : now[at].filter((other) => other !== label)));
    } else {
      setPicked((now) => put(now, at, [label]));
      setOwn((now) => put(now, at, ''));
    }
  };
  const write = (at: number, text: string) => {
    setOwn((now) => put(now, at, text));
    if (!questions[at].multiSelect && text) setPicked((now) => put(now, at, []));
  };
  // In the order Claude listed them, however they were clicked.
  const answers = questions.map((question, at) => [
    ...question.options.map((option) => option.label).filter((label) => picked[at].includes(label)),
    ...(own[at].trim() ? [own[at].trim()] : []),
  ].join(', '));
  const ready = answers.every(Boolean);
  const send = () => decide({ answers: { answers: Object.fromEntries(questions.map((question, at) => [question.question, answers[at]])) } });

  return (
    <>
      <div ref={list} className="ag-questions">
        {questions.map((question, at) => (
          <div key={question.question} className="ag-question" role="group" aria-label={question.question}>
            <p className="ag-question-title">{question.question}{question.multiSelect && <span className="ag-note"> Pick any</span>}</p>
            {question.options.map((option) => (
              <label key={option.label} className="ag-option">
                <input
                  type={question.multiSelect ? 'checkbox' : 'radio'}
                  name={`q${at}`}
                  checked={picked[at].includes(option.label)}
                  onChange={(event) => pick(at, option.label, event.target.checked)}
                />
                <span>{option.label}{option.description && <small>{option.description}</small>}</span>
              </label>
            ))}
            <input
              className="ag-reply"
              value={own[at]}
              placeholder="Or your own answer"
              aria-label={`Your own answer to: ${question.question}`}
              maxLength={5000}
              {...cardField(id)}
              onChange={(event) => write(at, event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape') event.currentTarget.blur(); }}
            />
          </div>
        ))}
      </div>
      {scrolls && <p className="ag-note">Scroll to see every choice.</p>}
      {sendable && own[0] === draft && !picked[0].length && <p className="ag-note">Say “send it” to send this, or say something else to change it.</p>}
      <div className="ag-actions">
        {aside}
        <button type="button" className="ag-btn" data-primary disabled={busy || !ready} onClick={send}>Send</button>
      </div>
    </>
  );
}
