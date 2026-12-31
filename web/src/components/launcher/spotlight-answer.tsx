'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  getAssistantState,
  getAssistantThread,
  onAssistantCards,
  onAssistantThread,
  openWebApp,
  repeatAssistantReply,
  copyText,
  fitSpotlight,
  type AssistantCard,
  type AssistantThread,
} from '@/lib/desktop/bridge';
import { errMsg } from '@/lib/desktop/errors';
import { ActionCard } from './eavesy-conversation';
import { latestExchange, splitAsk, toolLabel } from './eavesy-model';
import { useLiveLines } from './use-live-lines';
import type { Flash } from './types';

/** The conversation as the search window needs it: the thread and the cards waiting for a click. */
export function useConversation() {
  const [thread, setThread] = useState<AssistantThread>({ busy: false, turns: [] });
  const [cards, setCards] = useState<AssistantCard[]>([]);
  const reload = useCallback(() => {
    getAssistantThread().then((next) => { if (next) setThread(next); }).catch(() => undefined);
    getAssistantState().then((state) => { if (state) setCards(state.cards); }).catch(() => undefined);
  }, []);
  useEffect(() => {
    reload();
    const offs = [onAssistantThread(setThread), onAssistantCards(setCards)];
    return () => { for (const off of offs) void off.then((stop) => stop()); };
  }, [reload]);
  return { thread, cards, reload };
}

interface Props {
  thread: AssistantThread;
  cards: AssistantCard[];
  reload: () => void;
  /** The recording open for Eavesy, while you're talking. */
  listeningTo: string | null;
  /** What you said is being written down. */
  writing: boolean;
  flash: Flash;
  /** Counts the times the window was opened. */
  opened: number;
}

/** The answer's scrolling space. The window grows and shrinks with what's in it, and is itself again after. */
function Answer({ opened, top, children }: { opened: number; /** Changes when reading starts over. */ top: unknown; children: ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => { scroller.current?.scrollTo({ top: 0 }); }, [top]);
  useLayoutEffect(() => {
    const [outer, inner] = [scroller.current, content.current];
    if (!outer || !inner) return;
    const parts = [...(outer.parentElement?.children ?? [])].filter((part) => part !== outer);
    let last = 0;
    const fit = () => {
      const around = parts.reduce((sum, part) => sum + part.getBoundingClientRect().height, 0);
      // 2: the panel's border.
      const height = Math.ceil(around + inner.getBoundingClientRect().height) + 2;
      if (height === last) return;
      last = height;
      void fitSpotlight(height).catch(() => undefined);
    };
    const watch = new ResizeObserver(fit);
    for (const part of [inner, ...parts]) watch.observe(part);
    return () => watch.disconnect();
    // Each opening starts at the window's own height.
  }, [opened]);
  useEffect(() => () => { void fitSpotlight(null).catch(() => undefined); }, []);
  return <div className="sp-answer" ref={scroller}><div ref={content}>{children}</div></div>;
}

/**
 * What you asked last and Eavesy's answer, under the search window's bar. The rest of the
 * conversation is in the panel. Everything Eavesy says is plain text, never HTML.
 */
export function SpotlightAnswer({ thread, cards, reload, listeningTo, writing, flash, opened }: Props) {
  const heard = useLiveLines(listeningTo, 3).map((line) => line.text).join(' ').trim();
  const { asked, answer } = latestExchange(thread.turns);
  const listening = listeningTo !== null;
  const last = answer.filter((turn) => turn.text.trim()).at(-1);
  const failed = (fallback: string) => (error: unknown) => flash(errMsg(error, fallback), 4500);

  // A new question starts at the top; its answer is read from there.
  const top = `${asked?.id}:${listening}`;

  return (
    <Answer opened={opened} top={top}>
      {listening || writing ? (
        <p className="sp-heard" data-empty={!heard || undefined} aria-live="off">
          {heard || (listening ? 'Ask a question, or say what you need done.' : 'Writing it down…')}
        </p>
      ) : <>
        {!asked && cards.length === 0 && <p className="sp-heard" data-empty>Ask a question, or say what you need done.</p>}
        {asked && <p className="sp-asked">{splitAsk(asked.text).question}</p>}
        <div aria-live="polite">
          {answer.map((turn) => (
            <div key={turn.id}>
              {turn.steps.map((step, i) => (
                <p key={`${step.tool}-${i}`} className="sp-step" data-ok={step.ok}>
                  {toolLabel(step.tool)}{step.line ? ` · ${step.line}` : '…'}
                  {step.cloudJob && <> · <button type="button" className="ev-link" onClick={() => void openWebApp(`/browser#computer-${step.cloudJob}`).catch(failed('Couldn’t open that'))}>Open cloud computer</button></>}
                </p>
              ))}
              {turn.text && <p className="sp-said">{turn.text}</p>}
            </div>
          ))}
          {thread.settled?.map((line, i) => <p key={`settled-${i}`} className="sp-step">{line}</p>)}
          {thread.busy && <span className="ev-turn-thinking" role="img" aria-label="Eavesy is working on it"><i /><i /><i /></span>}
        </div>
        {last && !thread.busy && (
          <p className="sp-after">
            <button type="button" onClick={() => void copyText(last.text).then(() => flash('Copied'), failed('Couldn’t copy that'))}>Copy</button>
            <button type="button" onClick={() => void repeatAssistantReply(last.id).catch(failed('Couldn’t say that'))}>Read aloud</button>
          </p>
        )}
        {cards.map((card) => <ActionCard key={card.id} card={card} flash={flash} onDone={reload} />)}
      </>}
    </Answer>
  );
}
