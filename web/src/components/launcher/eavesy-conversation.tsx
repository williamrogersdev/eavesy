import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, EyeOff, Paperclip, ShieldAlert, Volume2 } from 'lucide-react';
import {
  decideAssistantCard,
  dontRememberTurn,
  forgetAssistantNote,
  openSettingsWindow,
  openWebApp,
  repeatAssistantReply,
  setAssistantOffRecord,
  stopAssistant,
  type AssistantBook,
  type AssistantCard,
} from '@/lib/desktop/bridge';
import { errMsg } from '@/lib/desktop/errors';
import { Bubble, Button, Mascot, Menu } from './ui';
import { acceptLabel, foldAppWork, modeIsLoud, modeLabel, rulesWaitingLine, splitAsk, toolLabel, workingLine, workLabel } from './eavesy-model';
import type { Eavesy } from './use-eavesy';
import type { Flash } from './types';

/**
 * The conversation with Eavesy, opened in place over the captures
 * (docs/plans/assistant.md B and C): the thread, the cards waiting for a click
 * and the permission mode. You type in the panel's one ask bar below it.
 * Everything Eavesy says is shown as plain text, never as HTML.
 */
export function EavesyConversation({ eavesy, flash, onBack }: { eavesy: Eavesy; flash: Flash; onBack: () => void }) {
  const { thread, state, now, rulesWaiting, taught, clearing, holding, undone } = eavesy;
  const scrollRef = useRef<HTMLDivElement>(null);
  const undo = (note: string, book: AssistantBook = 'setup') => {
    forgetAssistantNote(note, book)
      .then(() => eavesy.markUndone(note))
      .catch((error: unknown) => flash(errMsg(error, 'Couldn’t undo that'), 4000, 'warn'));
  };

  const turnCount = thread.turns.length;
  const cardCount = state?.cards.length ?? 0;
  const waiting = state?.cards.at(-1)?.id;
  const rulesShown = rulesWaitingLine(rulesWaiting) !== null;
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: waiting ? 'instant' : 'smooth' });
  }, [turnCount, cardCount, thread.busy, waiting]);

  // A card's buttons stay in sight while it waits, unless you scroll up to read: the answer above
  // it may still be growing, and a smooth scroll doesn't run while the panel is hidden.
  useEffect(() => {
    const box = scrollRef.current;
    if (!waiting || !box) return;
    let atEnd = true;
    const scrolled = () => { atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 24; };
    const show = () => { if (atEnd) box.scrollTo({ top: box.scrollHeight, behavior: 'instant' }); };
    show();
    box.addEventListener('scroll', scrolled);
    // Every turn, and what Eavesy is doing now, is in the list, which is always here.
    const grown = new ResizeObserver(show);
    grown.observe(box);
    for (const part of box.children) grown.observe(part);
    return () => {
      grown.disconnect();
      box.removeEventListener('scroll', scrolled);
    };
  }, [waiting, rulesShown]);

  const dontRemember = (id: number) => {
    dontRememberTurn(id)
      .then((line) => flash(line, 4000))
      .catch((error: unknown) => flash(errMsg(error, 'Couldn’t do that'), 4000, 'warn'));
  };

  const offRecord = thread.off_record === true;
  const toggleOffRecord = () => {
    setAssistantOffRecord(!offRecord).catch((error: unknown) => flash(errMsg(error, 'Couldn’t change that'), 5000, 'warn'));
  };

  const stop = () => {
    stopAssistant().catch((error: unknown) => flash(errMsg(error, 'Couldn’t stop'), 4000, 'warn'));
  };
  const working = workingLine(thread.apps);

  const effective = state?.effective ?? 'ask';
  const loud = modeIsLoud(effective);

  return (
    <div className="ev-eavesy">
      <div className="ev-eavesy-head">
        <Button variant="ghost" size="sm" icon={ChevronLeft} className="ev-eavesy-back" title="Back to your library (esc)" onClick={onBack}>
          Library
        </Button>
        <span className="ev-eavesy-spacer" />
        <Menu
          align="end"
          trigger={(
            <button type="button" className="ev-mode" data-loud={loud} aria-label={`Permission mode: ${state ? modeLabel(state, now) : 'Ask'}`}>
              {loud && <ShieldAlert size={13} strokeWidth={1.75} aria-hidden />}
              {state ? modeLabel(state, now) : 'Ask'}
            </button>
          )}
          items={[
            { label: 'Ask: confirm sends and changes', onSelect: () => eavesy.chooseMode('ask', null) },
            { label: 'Auto: run safe ones, ask the rest', onSelect: () => eavesy.chooseMode('auto', null) },
            'separator',
            { label: 'Bypass for an hour', tone: 'warn', onSelect: () => eavesy.chooseMode('bypass', 60) },
            { label: 'Bypass until I turn it off', tone: 'warn', onSelect: () => eavesy.chooseMode('bypass', null) },
          ]}
        />
        {/* Once you've said something off the record, only Clear ends it. */}
        {(!offRecord || turnCount === 0) && (
          <Button variant="quiet" size="sm" aria-pressed={offRecord} title={offRecord ? 'Go back on the record' : 'Eavesy won’t read or keep notes in this conversation'} onClick={toggleOffRecord}>
            <EyeOff size={13} strokeWidth={1.75} aria-hidden /> {offRecord ? 'On the record' : 'Off the record'}
          </Button>
        )}
        {turnCount > 0 && (
          <Button variant="quiet" size="sm" disabled={thread.busy || holding} onClick={eavesy.startClear}>
            Clear
          </Button>
        )}
      </div>
      {taught !== null && (
        <div role="alertdialog" aria-label="Clear the conversation" className="ev-banner ev-clear-ask" data-tone="quiet">
          <span>{taught === 1 ? 'Eavesy kept a note from this conversation.' : `Eavesy kept ${taught} notes from this conversation.`} Forget {taught === 1 ? 'it' : 'them'} too?</span>
          <span className="ev-clear-actions">
            <Button variant="primary" size="sm" disabled={clearing} onClick={() => eavesy.clear(true)}>Clear and forget</Button>
            <Button variant="outline" size="sm" disabled={clearing} onClick={() => eavesy.clear(false)}>Keep {taught === 1 ? 'it' : 'them'}</Button>
            <Button variant="quiet" size="sm" disabled={clearing} onClick={eavesy.cancelClear}>Cancel</Button>
          </span>
        </div>
      )}
      {offRecord && (
        <div role="status" className="ev-banner" data-tone="quiet">
          <span>Off the record: Eavesy doesn’t read or keep notes in this conversation. Clear it to go back on the record.</span>
        </div>
      )}
      {state?.tampered && (
        <div role="alert" className="ev-banner">
          <span>Your rules changed outside Eavesy, so it’s on Ask. Choose a mode to confirm.</span>
        </div>
      )}
      <div className="ev-eavesy-scroll" ref={scrollRef}>
        {turnCount === 0 && cardCount === 0 && (
          <div className="ev-eavesy-empty-wrap">
            <div className="ev-eavesy-empty">
              <Mascot state="idle" />
              <Bubble tail="left">
                Ask me about anything you’ve captured, what I’ve done, or how I can help on this Mac.
                {eavesy.talkKeys ? ` Type below, or press ${eavesy.talkKeys} anywhere and just talk.` : ' Type below, or press the mic and talk.'}
              </Bubble>
            </div>
            <div className="ev-eavesy-starters" role="group" aria-label="Suggested prompts">
              {[
                'Summarize my convos from yesterday',
                'What can you do on my Mac?',
                'What have you done today?',
                'What’s on my screen & clipboard?',
                'Summarize my latest captures',
              ].map((starter) => (
                <button
                  key={starter}
                  type="button"
                  className="ev-starter-chip"
                  disabled={thread.busy || holding}
                  onClick={() => void eavesy.send(starter).catch((error: unknown) => flash(errMsg(error, 'Couldn’t send that'), 4000, 'warn'))}
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        )}
        <ol className="ev-turns" aria-live="polite">
          {foldAppWork(thread.turns).map(({ turn, work }) => {
            if (work) {
              return (
                <li key={`work-${work.id}`} className="ev-turn" data-who="eavesy">
                  <details className="ev-work">
                    <summary>{workLabel(work)}</summary>
                    <ol>
                      {work.lines.map((line, i) => <li key={i} className="ev-turn-step" data-ok={line.ok}>{line.text}</li>)}
                    </ol>
                  </details>
                </li>
              );
            }
            const { question, about } = turn.who === 'you' ? splitAsk(turn.text) : { question: turn.text, about: [] };
            const cloudStepOnly = !question && turn.steps.length > 0 && turn.steps.every(step => step.cloudJob);
            return (
              <li key={turn.id} className="ev-turn" data-who={turn.who}>
                {turn.who === 'eavesy' && !cloudStepOnly && <span className="ev-turn-name">Eavesy</span>}
                {turn.steps.map((step, i) => (
                  <span key={`${step.tool}-${i}`} className="ev-turn-step" data-ok={step.ok}>
                    {step.remembered && undone.has(step.remembered)
                      ? `Forgot: ${step.remembered}`
                      : step.cloudJob && step.tool.endsWith('_propose')
                        ? toolLabel(step.tool)
                        : <>{toolLabel(step.tool)}{step.line ? ` · ${step.line}` : '…'}</>}
                    {step.cloudJob && (
                      <> · <button type="button" className="ev-link" onClick={() => void openWebApp(`/browser#computer-${step.cloudJob}`).catch((error: unknown) => flash(errMsg(error, 'Couldn’t open the cloud computer'), 4000, 'warn'))}>Open cloud computer</button></>
                    )}
                    {step.remembered && !undone.has(step.remembered) && (
                      <> · <button type="button" className="ev-link" onClick={() => undo(step.remembered ?? '', step.book)}>Undo</button></>
                    )}
                  </span>
                ))}
                {question && <p className="ev-turn-text">{question}</p>}
                {about.length > 0 && (
                  <span className="ev-turn-about" title="Their words went with this question">
                    <Paperclip size={12} strokeWidth={1.75} aria-hidden />
                    {about.join(', ')}
                  </span>
                )}
                <span className="ev-turn-meta">
                  {turn.who === 'you' ? (turn.spoken ? 'Said' : 'Typed') : turn.spoken ? 'Spoken' : null}
                  {turn.who === 'you' && turn.unremembered && <span>Not remembered</span>}
                  {turn.who === 'you' && !turn.unremembered && !offRecord && (
                    <button type="button" className="ev-link" disabled={thread.busy || holding} onClick={() => dontRemember(turn.id)}>Don’t remember</button>
                  )}
                  {turn.who === 'eavesy' && turn.text && (
                    <button type="button" className="ev-link" aria-label="Say it again" onClick={() => void repeatAssistantReply(turn.id).catch((error: unknown) => flash(errMsg(error, 'Couldn’t say it'), 4000, 'warn'))}>
                      <Volume2 size={12} strokeWidth={1.75} aria-hidden /> Repeat
                    </button>
                  )}
                  {turn.who === 'eavesy' && turn.text && (
                    <button type="button" className="ev-link" onClick={() => void navigator.clipboard.writeText(turn.text).then(() => flash('Copied', 1500), () => flash('Couldn’t copy that', 4000, 'warn'))}>Copy</button>
                  )}
                </span>
              </li>
            );
          })}
          {thread.busy && (
            <li className="ev-turn" data-who="eavesy">
              <span className="ev-turn-name">Eavesy</span>
              <span className="ev-turn-now">
                <span className="ev-turn-thinking" aria-label={working ? undefined : 'Eavesy is thinking'} aria-hidden={working !== null}><i /><i /><i /></span>
                {working && <span className="ev-turn-doing">{working}</span>}
                <Button variant="outline" size="sm" onClick={stop}>Stop</Button>
              </span>
            </li>
          )}
          {thread.settled?.map((line, i) => (
            <li key={`settled-${i}`} className="ev-turn" data-who="eavesy"><span className="ev-turn-step">{line}</span></li>
          ))}
        </ol>
        {rulesWaitingLine(rulesWaiting) && (
          <p className="ev-turn-step ev-rules-waiting">
            {rulesWaitingLine(rulesWaiting)} · <button type="button" className="ev-link" onClick={() => void openSettingsWindow('assistant')}>Review in Settings</button>
          </p>
        )}
        {state?.cards.map((card) => (
          <ActionCard key={card.id} card={card} flash={flash} onDone={eavesy.reloadState} />
        ))}
      </div>
    </div>
  );
}

/** A card: exactly what will happen, row by row. Only these buttons run it (C1, C2). */
export function ActionCard({ card, flash, onDone }: { card: AssistantCard; flash: Flash; onDone: () => void }) {
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(card.rows.map((row) => row.id)));
  const [busy, setBusy] = useState(false);

  const decide = (accepted: string[]) => {
    setBusy(true);
    decideAssistantCard(card.id, accepted)
      .then((ran) => { if (ran) flash(ran.summary, 4000); })
      .catch((error: unknown) => flash(errMsg(error, 'Couldn’t do that'), 5000, 'warn'))
      .finally(() => { setBusy(false); onDone(); });
  };

  const toggle = (id: string) => setTicked((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  return (
    <section className="ev-action" aria-label={card.title}>
      {card.requester !== 'You' && <span className="ev-action-who">{card.requester} is asking</span>}
      <h4 className="ev-action-title">{card.title}</h4>
      {card.warning && <p className="ev-action-warn">{card.warning}</p>}
      {card.rows.length > 0 && (
        <div className="ev-action-rows">
          {card.rows.map((row) => (
            <label key={row.id} className="ev-action-row">
              <input type="checkbox" checked={ticked.has(row.id)} disabled={busy} onChange={() => toggle(row.id)} />
              <span>{row.label}</span>
            </label>
          ))}
        </div>
      )}
      <div className="ev-action-buttons">
        <Button variant="quiet" size="sm" disabled={busy} onClick={() => decide([])}>Don’t</Button>
        <Button
          variant="primary"
          size="sm"
          loading={busy}
          disabled={card.rows.length > 0 && ticked.size === 0}
          onClick={() => decide(card.rows.filter((row) => ticked.has(row.id)).map((row) => row.id))}
        >
          {acceptLabel(card, ticked)}
        </Button>
      </div>
    </section>
  );
}
