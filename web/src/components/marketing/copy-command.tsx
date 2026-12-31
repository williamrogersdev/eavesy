import { Check, Copy } from 'lucide-react';
import { useState } from 'react';

export function CopyCommand({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
    window.setTimeout(() => setState('idle'), 1500);
  };
  return (
    <div className="mt-1.5 flex h-10 items-center gap-2 rounded-full bg-ev-well pl-4 pr-1 text-sm text-ev-ink">
      <code className="min-w-0 flex-1 truncate text-left font-mono text-[12.5px]">{text}</code>
      <button
        type="button"
        onClick={() => void copy()}
        className="inline-flex h-8 flex-none items-center gap-1 rounded-full bg-ev-raised px-3 font-round text-xs font-bold text-ev-ink shadow-[var(--ev-e-2)] hover:bg-ev-paper"
        aria-label={label}
      >
        {state === 'copied' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        <span aria-live="polite">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Select it' : 'Copy'}</span>
      </button>
    </div>
  );
}
