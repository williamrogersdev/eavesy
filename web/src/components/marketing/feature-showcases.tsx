import { ArrowRight, Check, Sparkles } from 'lucide-react';
import { Link } from '@/components/ui/app-link';
import { cn } from '@/lib/utils';
import { SHOWCASES, type Showcase } from './content';
import { SectionLabel } from './ui';
import { ShowcaseVisualFor } from './visuals';

export function FeatureShowcases() {
  return (
    <section id="features" className="px-6 py-24">
      <div className="mx-auto max-w-2xl text-center">
        <SectionLabel>
          <Sparkles className="h-3.5 w-3.5 text-ev-coat" /> Built for your agents
        </SectionLabel>
        <h2 className="mt-5 text-balance text-4xl font-extrabold tracking-tight sm:text-5xl">
          Tell one agent. <span className="text-ev-coat">The others know.</span>
        </h2>
        <p className="mx-auto mt-4 max-w-lg text-ev-ink-2">
          Stop copying between chats and computers. What one agent learns is there
          for the next one, and for you.
        </p>
      </div>

      <div className="mx-auto mt-20 flex max-w-5xl flex-col gap-24">
        {SHOWCASES.map((s) => (
          <ShowcaseRow key={s.title} showcase={s} />
        ))}
      </div>
    </section>
  );
}

function ShowcaseRow({ showcase }: { showcase: Showcase }) {
  const { icon: Icon, eyebrow, title, body, points, link, flip, visual } = showcase;
  return (
    <div className="grid items-center gap-10 md:grid-cols-2">
      <div className={cn(flip && 'md:order-2')}>
        <div className="flex items-center gap-2 text-sm font-medium text-ev-coat">
          <Icon className="h-4 w-4" />
          {eyebrow}
        </div>
        <h3 className="mt-3 text-2xl font-extrabold tracking-tight sm:text-3xl">{title}</h3>
        <p className="mt-4 text-ev-ink-2">{body}</p>
        <ul className="mt-6 space-y-2.5">
          {points.map((p) => (
            <li key={p} className="flex items-center gap-2.5 text-sm text-ev-ink">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-ev-leaf-soft text-ev-leaf">
                <Check className="h-3 w-3" strokeWidth={3} />
              </span>
              {p}
            </li>
          ))}
        </ul>
        <Link href={link.href} className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-ev-coat underline-offset-4 hover:underline">
          {link.label} <ArrowRight className="h-4 w-4" />
        </Link>
      </div>
      <div className={cn(flip && 'md:order-1')}>
        <ShowcaseVisualFor kind={visual} />
      </div>
    </div>
  );
}
