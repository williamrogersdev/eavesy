import { Asterisk, Bot, type LucideIcon, MousePointer2, Sparkle, SquareTerminal } from 'lucide-react';
import { type AgentApp, agentApp } from '@/lib/agent-places';
import { cn } from '@/lib/utils';

const ICON: Record<AgentApp, LucideIcon> = { claude: Asterisk, codex: SquareTerminal, gemini: Sparkle, cursor: MousePointer2, other: Bot };

/** Which app an agent is, lit while it is at work. Words beside it say the same. */
export function AgentFace({ names, active, small }: { names: (string | null | undefined)[]; active?: boolean; small?: boolean }) {
  const Icon = ICON[agentApp(...names)];
  return (
    <span aria-hidden className={cn('relative grid shrink-0 place-items-center rounded-[var(--ev-r-ctl)]', small ? 'h-6 w-6' : 'h-9 w-9', active ? 'bg-ev-brand text-ev-on-brand' : 'bg-ev-well text-ev-ink-2')}>
      <Icon className={small ? 'h-3.5 w-3.5' : 'h-5 w-5'} strokeWidth={2} />
    </span>
  );
}

export function AtWork({ className }: { className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 font-medium text-ev-leaf', className)}>
      <span aria-hidden className="relative flex h-2 w-2">
        <span className="absolute inset-0 rounded-full bg-ev-leaf opacity-60 motion-safe:animate-ping" />
        <span className="relative h-2 w-2 rounded-full bg-ev-leaf" />
      </span>
      At work
    </span>
  );
}
