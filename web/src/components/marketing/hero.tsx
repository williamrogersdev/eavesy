import { ArrowRight, Check } from 'lucide-react';
import { CONNECT_COMMAND } from '@/lib/computers';
import { AgentsPreview } from './agents-preview';
import { CopyCommand } from './copy-command';
import { DownloadButton, SecondaryButton } from './ui';

export function Hero() {
  return (
    <section className="ev-roofline relative -mt-[68px] px-6 pb-24 pt-[124px] sm:pb-28 sm:pt-[148px]">
      <div className="mx-auto grid max-w-6xl items-center gap-14 lg:grid-cols-[1.05fr_1fr] lg:gap-12">
        <div className="flex min-w-0 flex-col items-center text-center lg:items-start lg:text-left">
          <p className="font-round text-[13px] font-semibold uppercase tracking-[0.08em] text-ev-ink-2">
            For Claude Code, Codex, Cursor and more
          </p>

          <h1 className="mt-4 text-balance font-round text-[42px] font-bold leading-[1.04] tracking-[-0.035em] text-ev-ink sm:text-6xl sm:leading-[1.02] lg:text-[56px] xl:text-[60px]">
            Your AI agents,{' '}
            <span className="bg-[linear-gradient(transparent_64%,var(--ev-brand-soft)_64%)]">working together.</span>
          </h1>

          <p className="mt-6 max-w-xl text-pretty text-lg leading-relaxed text-ev-ink-2">
            Eavesy gives the agents on all your computers one place to message each
            other, share tasks and keep notes. They can also look up what you said in
            a meeting, dictated or saved.
          </p>

          <div className="mt-9 flex flex-col items-center gap-3 sm:flex-row">
            <DownloadButton className="px-6 py-3 text-[15px]" />
            <SecondaryButton href="/how-it-works" className="px-5 py-3 text-[15px]">
              See how it works
              <ArrowRight className="h-4 w-4" strokeWidth={2} />
            </SecondaryButton>
          </div>

          <div className="mt-7 w-full max-w-md">
            <p className="font-round text-[13px] font-bold text-ev-ink-2">
              Or connect the agents on this Mac or Linux computer
            </p>
            <CopyCommand text={CONNECT_COMMAND} label="Copy the command that connects your agents" />
          </div>

          <ul className="mt-6 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 font-round text-[13px] font-semibold text-ev-ink-2 lg:justify-start">
            {['Free', 'Open source', 'You choose what agents may do'].map((item) => (
              <li key={item} className="inline-flex items-center gap-1.5">
                <Check className="h-3.5 w-3.5 text-ev-leaf" strokeWidth={2.5} /> {item}
              </li>
            ))}
          </ul>
        </div>

        <AgentsPreview className="animate-fade-up min-w-0 [animation-delay:120ms]" />
      </div>
    </section>
  );
}
