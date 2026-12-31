import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

export function CopyCommand({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  const command = useRef<HTMLElement>(null);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const select = () => {
    if (command.current) window.getSelection()?.selectAllChildren(command.current);
  };
  const copy = async () => {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
      timer.current = window.setTimeout(() => setState('idle'), 1500);
    } catch {
      // The whole command stays in view and is selected, ready for the copy keys.
      setState('failed');
      select();
    }
  };
  return (
    <div className="mt-1.5 flex min-h-10 items-center gap-2 rounded-[20px] bg-ev-well py-1 pl-4 pr-1 text-sm text-ev-ink">
      <code ref={command} className={cn('min-w-0 flex-1 text-left font-mono text-[12.5px]', state === 'failed' ? 'select-all break-all' : 'truncate')}>{text}</code>
      <button
        type="button"
        onClick={() => void copy()}
        className="inline-flex h-8 flex-none items-center gap-1 rounded-full bg-ev-raised px-3 font-round text-xs font-bold text-ev-ink shadow-[var(--ev-e-2)] hover:bg-ev-paper"
        aria-label={state === 'failed' ? `Try again: ${label}` : label}
      >
        {state === 'copied' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Try again' : 'Copy'}
      </button>
      <span role="status" className="sr-only">
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Could not copy by itself. The command is selected, so press the copy keys.' : ''}
      </span>
    </div>
  );
}
