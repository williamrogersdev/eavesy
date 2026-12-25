import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, Check, Copy, Mic } from 'lucide-react';
import { startedTyping, cardField } from './card-keys';

/** A row that just slid under the pointer can't be pressed by a click meant for what was there. */
const ARM_MS = 600;

/** False for a moment after `key` changes, while rows may not be pressed. */
export function useArmed(key: string | number | null): boolean {
  const [armed, setArmed] = useState<string | number | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setArmed(key), ARM_MS);
    // Forgotten on the way out, so coming back to a question waits again.
    return () => { clearTimeout(timer); setArmed(null); };
  }, [key]);
  return armed === key;
}

/** The choices under a question, one full-width row each. */
export const Rows = ({ label, children }: { label: string; children: ReactNode }) =>
  <div className="ag-rows" role="group" aria-label={label}>{children}</div>;

interface RowProps {
  label: string;
  detail?: string;
  /** For a choice of several: whether this one is picked. */
  picked?: boolean;
  disabled: boolean;
  onPress: () => void;
}

export function Row({ label, detail, picked, disabled, onPress }: RowProps) {
  return (
    <button type="button" className="ag-row" aria-pressed={picked} disabled={disabled} onClick={onPress}>
      <span>{label}{detail && <small>{detail}</small>}</span>
      {picked && <Check size={17} strokeWidth={2.2} aria-hidden />}
    </button>
  );
}

interface FieldProps {
  id: number;
  label: string;
  value: string;
  /** What's in the field is as Eavesy put it there, so leaving it doesn't count as typing. */
  untouched: boolean;
  /** There's an answer to send, typed or picked. */
  ready: boolean;
  busy: boolean;
  maxLength: number;
  /** The words are copied for you to paste, because the session stopped waiting. */
  copies?: boolean;
  send: string;
  onChange: (text: string) => void;
  onSend: () => void;
  /** Starts a dictation that answers this, or stops it. */
  talk?: { listening: boolean; toggle: () => void };
}

/** The line at the foot of the bar: type or say an answer of your own. */
export function Field({ id, label, value, untouched, ready, busy, maxLength, copies, send, onChange, onSend, talk }: FieldProps) {
  const box = useRef<HTMLTextAreaElement>(null);
  // As tall as what's in it; past the limit in styles.css it scrolls.
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight}px`;
  }, [value]);
  const listening = !!talk?.listening;
  return (
    <div className="ag-field">
      <textarea
        ref={box}
        rows={1}
        value={value}
        placeholder={listening ? 'Listening…' : label}
        aria-label={label}
        maxLength={maxLength}
        {...cardField(id, untouched)}
        onChange={(event) => {
          // You may have come back to a field you'd left as it was.
          if (untouched) startedTyping(id);
          onChange(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.currentTarget.blur();
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (ready && !busy) onSend();
        }}
      />
      {talk && (listening || !ready) ? (
        <button type="button" className="ag-round" data-listening={listening || undefined} title={listening ? 'Stop listening' : 'Say your answer'} aria-label={listening ? 'Stop listening' : 'Say your answer'} onClick={talk.toggle}>
          <Mic size={17} strokeWidth={2} />
        </button>
      ) : (
        <button type="button" className="ag-round" disabled={busy || !ready} title={send} aria-label={send} onClick={onSend}>
          {copies ? <Copy size={16} strokeWidth={2} /> : <ArrowUp size={18} strokeWidth={2.2} />}
        </button>
      )}
    </div>
  );
}
