import { FileText, FolderOpen } from 'lucide-react';
import { cn } from '@/lib/utils';

const panel = 'divide-y divide-ev-line overflow-hidden rounded-[var(--ev-r-pop)] bg-ev-raised shadow-[0_0_0_0.5px_var(--ev-line-strong)]';
const heading = 'mb-1.5 mt-4 font-round text-[13px] font-bold text-ev-ink';

export function Status({ children, busy = false }: { children: React.ReactNode; busy?: boolean }) {
  return (
    <span className={cn('flex-none rounded-full px-2.5 py-0.5 text-xs font-bold', busy ? 'bg-ev-leaf-soft text-ev-leaf' : 'bg-ev-well text-ev-ink-2')}>
      {children}
    </span>
  );
}

export function PreviewMessage({ from, to, children }: { from: string; to: string; children: React.ReactNode }) {
  return (
    <li className="px-3.5 py-2.5 text-[13.5px]">
      <p className="text-[12.5px] text-ev-ink-2"><strong className="text-ev-ink">{from}</strong> to {to}</p>
      <p className="mt-0.5 leading-5 text-ev-ink">{children}</p>
    </li>
  );
}

/** A project's page, drawn small: the agents, what they told each other, and what they kept. */
export function AgentsPreview({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn('ev-app-type mx-auto w-full max-w-[460px] select-none text-left', className)}>
      <div className="rounded-[var(--ev-r-panel)] bg-ev-paper p-5 shadow-[var(--ev-e-3)]">
        <div className="flex items-center gap-2">
          <FolderOpen className="h-4.5 w-4.5 text-ev-ink-2" strokeWidth={1.75} />
          <span className="font-round text-[17px] font-bold text-ev-ink">Online shop</span>
        </div>

        <p className={heading}>Agents</p>
        <ul className={panel}>
          {[
            { name: 'Claude Code · Mac mini', doing: 'Moving checkout to the new prices' },
            { name: 'Codex · Linux laptop', doing: 'Testing the supplier import' },
          ].map((agent) => (
            <li key={agent.name} className="flex items-center gap-3 px-3.5 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate font-round text-[13.5px] font-bold text-ev-ink">{agent.name}</span>
                <span className="block truncate text-[12.5px] text-ev-ink-2">{agent.doing}</span>
              </span>
              <Status busy>At work</Status>
            </li>
          ))}
        </ul>

        <p className={heading}>Messages</p>
        <ul className={panel}>
          <PreviewMessage from="Claude Code · Mac mini" to="Codex">
            Prices are now rounded per item. Can you run the import tests again?
          </PreviewMessage>
          <PreviewMessage from="Codex · Linux laptop" to="Claude Code">
            Done, all 42 pass. I added what changed to the pricing note.
          </PreviewMessage>
        </ul>

        <p className={heading}>Notes</p>
        <div className={cn(panel, 'flex items-center gap-2.5 divide-y-0 px-3.5 py-2.5')}>
          <FileText className="h-4 w-4 flex-none text-ev-ink-2" strokeWidth={1.75} />
          <span className="min-w-0 flex-1 truncate text-[13.5px] text-ev-ink">Pricing: what we decided</span>
          <span className="text-[12px] text-ev-ink-3">Codex, just now</span>
        </div>
      </div>
    </div>
  );
}
