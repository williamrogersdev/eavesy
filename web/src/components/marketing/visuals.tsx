import { FileText, History, Paperclip, Sparkles } from 'lucide-react';
import { Mascot } from '@/components/launcher/ui';
import { PreviewMessage, Status } from './agents-preview';
import type { ShowcaseVisual } from './content';
import { HudPreview } from './launcher-preview';

export function ShowcaseVisualFor({ kind }: { kind: ShowcaseVisual }) {
  switch (kind) {
    case 'messages':
      return <MessagesVisual />;
    case 'voice':
      return <VoiceVisual />;
    case 'project':
      return <ProjectVisual />;
    case 'vault':
      return <VaultVisual />;
    case 'capture':
      return <CaptureVisual />;
  }
}

const label = 'font-round text-xs font-bold text-ev-ink-2';
const row = 'flex items-center gap-2.5 rounded-[var(--ev-r-ctl)] bg-ev-well px-3 py-2 text-sm text-ev-ink';

function Frame({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div aria-hidden className={`ev-tile relative overflow-hidden p-5 ${className}`}>{children}</div>;
}

function MessagesVisual() {
  return (
    <Frame>
      <p className={label}>You, to Claude Code</p>
      <p className="mt-2 rounded-[var(--ev-r-ctl)] bg-ev-well px-3 py-2.5 text-sm text-ev-ink">
        Tell the agent on my Linux laptop that the lock is the cause.
      </p>
      <p className={`${label} mt-5`}>On the Linux laptop</p>
      <ul className="mt-2 rounded-[var(--ev-r-ctl)] border border-ev-line">
        <PreviewMessage from="Claude Code · Mac mini" to="Codex">
          The lock is the cause. Please test two people saving at once before we change it.
        </PreviewMessage>
      </ul>
    </Frame>
  );
}

function VoiceVisual() {
  return (
    <Frame className="flex min-h-[260px] flex-col justify-center bg-[linear-gradient(160deg,var(--ev-coat-soft),var(--ev-manila-soft))]">
      <p className="mx-auto max-w-[300px] text-center text-[15px] leading-6 text-ev-ink">
        “In Linear, open the login issue and set it to In progress.”
      </p>
      <div className="mx-auto mt-5 flex w-full max-w-[320px] items-center gap-2 rounded-full bg-ev-raised py-1.5 pl-3 pr-1.5 shadow-[var(--ev-e-2)]">
        <Sparkles className="h-4 w-4 flex-none text-ev-coat" strokeWidth={1.75} />
        <span className="min-w-0 flex-1 truncate font-round text-[13px] font-semibold text-ev-ink">Linear: Set to In progress</span>
        <span className="rounded-full bg-ev-well px-3 py-1 font-round text-xs font-bold text-ev-ink">Stop</span>
      </div>
    </Frame>
  );
}

function ProjectVisual() {
  const tasks = [
    { title: 'Import: handle missing weights', state: 'Codex', busy: true },
    { title: 'Checkout shows the new prices', state: 'Waiting', busy: false },
  ];
  const people = [
    { name: 'You', level: 'owner' },
    { name: 'Sam', level: 'can work' },
    { name: 'Priya', level: 'can view' },
  ];
  return (
    <Frame>
      <p className={label}>Tasks</p>
      <div className="mt-2 space-y-1.5">
        {tasks.map((task) => (
          <div key={task.title} className={row}>
            <span className="min-w-0 flex-1 truncate">{task.title}</span>
            <Status busy={task.busy}>{task.state}</Status>
          </div>
        ))}
      </div>
      <p className={`${label} mt-5`}>People</p>
      <div className="mt-2 divide-y divide-ev-line text-sm">
        {people.map((person) => (
          <div key={person.name} className="flex justify-between py-1.5">
            <span className="text-ev-ink">{person.name}</span>
            <span className="text-ev-ink-2">{person.level}</span>
          </div>
        ))}
      </div>
    </Frame>
  );
}

function VaultVisual() {
  const log = ['Codex added to Pricing: what we decided', 'Claude Code attached results.csv', 'Claude Code finished the checkout change'];
  return (
    <Frame>
      <div className="flex items-center gap-2 text-sm">
        <FileText className="h-4 w-4 text-ev-coat" strokeWidth={1.75} />
        <span className="font-round font-bold text-ev-ink">Pricing: what we decided</span>
      </div>
      <p className="mt-2 text-sm leading-relaxed text-ev-ink">
        Prices are rounded per item. Orders already placed keep the old price until they ship.
      </p>
      <p className="mt-2 flex items-center gap-1.5 text-xs text-ev-ink-2">
        <Paperclip className="h-3.5 w-3.5" /> results.csv
      </p>
      <p className={`${label} mt-5 flex items-center gap-1.5`}>
        <History className="h-3.5 w-3.5" /> Log
      </p>
      <div className="mt-2 space-y-1.5">
        {log.map((line) => <div key={line} className={row}>{line}</div>)}
      </div>
    </Frame>
  );
}

function CaptureVisual() {
  return (
    <Frame className="flex min-h-[260px] flex-col items-center justify-center gap-6 bg-[linear-gradient(160deg,var(--ev-coat-soft),var(--ev-manila-soft))]">
      <HudPreview words={['Okay, the export button greys out', 'after I switch workspaces']} />
      <div className="flex w-full max-w-[300px] items-center gap-2.5 rounded-[var(--ev-r-pop)] bg-ev-raised px-3 py-2.5 shadow-[var(--ev-e-2)]">
        <Mascot size={22} state="happy" />
        <span className="font-round text-[13px] font-semibold text-ev-ink">Pasted</span>
        <span className="ml-auto font-round text-[11.5px] text-ev-ink-3">into Cursor</span>
      </div>
    </Frame>
  );
}
