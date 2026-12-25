import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errMsg } from '@/lib/desktop/errors';
import { Field, Row, Rows, useArmed } from './bar';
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
  /** Starts a dictation that answers this, or stops it. */
  talk: { listening: boolean; toggle: () => void };
  /** Brings the session's app forward. */
  open: () => void;
}

/**
 * The part of the bar that answers the session: allow or deny a tool, or pick
 * answers to its questions. Give it a `key` per item, so nothing typed or
 * picked for one request carries over to the next.
 */
export function RequestCard({ id, sessionId, agent, app, request, draft, sendable, talk, open }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = (decision: Decision) => {
    setBusy(true);
    setError(null);
    void invoke('agents_decide', { id, sessionId, decision })
      .catch((reason: unknown) => setError(errMsg(reason, `Couldn’t send that. Answer it in ${app}.`)))
      .finally(() => setBusy(false));
  };
  const Body = request.questions.length > 0 ? Questions : Permission;
  return (
    <>
      <Body id={id} agent={agent} app={app} request={request} draft={draft} sendable={sendable} busy={busy} decide={decide} talk={talk} open={open} />
      {error && <p className="ag-note" role="alert">{error}</p>}
    </>
  );
}

/** Whether part of the element is scrolled out of sight. macOS hides scrollbars, so the bar says so. */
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

type BodyProps = Omit<Props, 'sessionId'> & { busy: boolean; decide: (decision: Decision) => void };

function Permission({ id, agent, app, request, busy, decide, open }: BodyProps) {
  const [instead, setInstead] = useState('');
  const armed = useArmed(id);
  const [detail, scrolls] = useScrolls<HTMLPreElement>();
  const deny = () => decide({ deny: { message: instead.trim() || null } });

  return (
    <>
      <pre ref={detail} className="ag-detail" tabIndex={0} aria-label={`Exactly what ${agent} wants to do`}>{request.detail}</pre>
      {scrolls && !request.cut && <p className="ag-note">Scroll to see all of it.</p>}
      {request.note && <p className="ag-note">{agent} says: {request.note}</p>}
      <Rows label="Your answer">
        {request.cut
          ? <Row label={`Read it in ${app}`} detail="It’s too long to show whole, so it can’t be allowed here." disabled={busy || !armed} onPress={open} />
          : <Row label="Allow" disabled={busy || !armed} onPress={() => decide({ allow: { rule: null } })} />}
        {!request.cut && request.rules.map((rule, index) => (
          <Row key={rule} label="Always allow" detail={rule} disabled={busy || !armed} onPress={() => decide({ allow: { rule: index } })} />
        ))}
        <Row label="Don’t allow" disabled={busy || !armed} onPress={() => decide({ deny: { message: null } })} />
      </Rows>
      <Field
        id={id}
        label={`Or tell ${agent} what to do instead`}
        value={instead}
        untouched={!instead}
        ready={!!instead.trim()}
        busy={busy}
        maxLength={2000}
        send="Don’t allow it, and send this"
        onChange={setInstead}
        onSend={deny}
      />
    </>
  );
}

/** One question at a time. A click on a choice answers it, unless you can pick several. */
function Questions({ id, request, draft, sendable, busy, decide, talk }: BodyProps) {
  const { questions } = request;
  const [at, setAt] = useState(0);
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []));
  // Dictated answers only ever go to a single question (request.rs `answers_from`).
  const single = questions.length === 1;
  const [own, setOwn] = useState<string[]>(() => questions.map(() => (single && draft) || ''));
  const armed = useArmed(`${id}:${at}`);
  const [list, scrolls] = useScrolls<HTMLDivElement>();
  useEffect(() => {
    if (draft === null || !single) return;
    if (!questions[0].multiSelect) setPicked([[]]);
    setOwn([draft]);
    // Only a new dictation fills the field: the questions never change for one request.
  }, [draft]);

  const question = questions[at];
  const last = at === questions.length - 1;
  const put = <T,>(values: T[], value: T) => values.map((old, index) => (index === at ? value : old));
  // In the order the agent listed them, however they were clicked.
  const answer = (index: number, labels: string[], text: string) => [
    ...questions[index].options.map((option) => option.label).filter((label) => labels.includes(label)),
    ...(text.trim() ? [text.trim()] : []),
  ].join(', ');
  const next = (labels: string[], text: string) => {
    const nowPicked = put(picked, labels);
    const nowOwn = put(own, text);
    setPicked(nowPicked);
    setOwn(nowOwn);
    if (!last) { setAt(at + 1); return; }
    decide({ answers: { answers: Object.fromEntries(questions.map((each, index) => [each.question, answer(index, nowPicked[index], nowOwn[index])])) } });
  };
  const press = (label: string) => {
    if (!question.multiSelect) { next([label], ''); return; }
    setPicked(put(picked, picked[at].includes(label) ? picked[at].filter((other) => other !== label) : [...picked[at], label]));
  };
  const choice = question.multiSelect || !own[at].trim() ? picked[at] : [];

  return (
    <>
      <p className="ag-title">{question.question}</p>
      {!single && (
        <p className="ag-note">
          Question {at + 1} of {questions.length}
          {at > 0 && <button type="button" className="ag-link" disabled={busy} onClick={() => setAt(at - 1)}>Back</button>}
        </p>
      )}
      {question.multiSelect && <p className="ag-note">Pick any, then send.</p>}
      <div ref={list} className="ag-scroll" key={at}>
        <Rows label={question.question}>
          {question.options.map((option) => (
            <Row
              key={option.label}
              label={option.label}
              detail={option.description}
              picked={question.multiSelect || picked[at].length > 0 ? choice.includes(option.label) : undefined}
              disabled={busy || !armed}
              onPress={() => press(option.label)}
            />
          ))}
        </Rows>
      </div>
      {scrolls && <p className="ag-note">Scroll to see every choice.</p>}
      {sendable && own[0] === draft && !picked[0].length && <p className="ag-note">Say “send it” to send this, or say something else to change it.</p>}
      <Field
        id={id}
        label="Or say something else"
        value={own[at]}
        untouched={own[at] === ((single && draft) || '')}
        ready={!!answer(at, choice, own[at])}
        busy={busy}
        maxLength={5000}
        send={last ? 'Send' : 'Next question'}
        onChange={(text) => setOwn(put(own, text))}
        onSend={() => next(choice, own[at])}
        talk={single ? talk : undefined}
      />
    </>
  );
}
