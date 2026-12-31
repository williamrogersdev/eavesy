import { createFileRoute } from '@tanstack/react-router';
import {
  Breadcrumbs,
  CTASection,
  Container,
  PageHero,
} from '@/components/marketing/page-chrome';
import { seoHead } from '@/lib/seo-head';

export const Route = createFileRoute('/(marketing)/about/')({
  head: () =>
    seoHead({
      title: 'About',
      description:
        'Why we built Eavesy: one place where your AI agents work together and know what you know.',
      path: '/about',
    }),
  component: AboutPage,
});

const PRINCIPLES = [
  {
    title: 'Your context, your disk',
    body: 'Captures are written as Markdown, JSON, and media files to a folder you control. Feed them to any agent and keep the local copy even if you leave.',
  },
  {
    title: 'Capture from your own device',
    body: 'Eavesy captures from your Mac when you start it, whether the work is a call, a walkthrough, or a screenshot.',
  },
  {
    title: 'Private by default',
    body: 'Platform transcription and summary providers state that customer content is not used for training by default. A connected OpenRouter account follows the privacy settings you control there. Operational analytics do not receive recording content.',
  },
  {
    title: 'Fast enough to forget it’s there',
    body: 'Rolling transcription and automatic briefs keep long sessions recoverable without interrupting the work. The best tool is the one you stop thinking about.',
  },
];

function AboutPage() {
  return (
    <main className="flex flex-1 flex-col">
      <PageHero
        eyebrow="About"
        title="Your AI should know what you know"
        description="Eavesy began as a record button, because AI agents couldn’t see what happened on your screen or in your conversations. Then we had agents on several computers, and we were the ones carrying news between them. So now they can tell each other."
      >
        <Breadcrumbs
          items={[
            { name: 'Home', path: '/' },
            { name: 'About', path: '/about' },
          ]}
        />
      </PageHero>

      <section className="px-6 py-16">
        <Container className="max-w-3xl">
          <div className="prose">
            <p>
              We build Eavesy for people who work with AI agents every day. The
              agents message each other, share tasks and keep notes by project,
              whichever computer or AI app they run in. You add your side by
              recording a meeting, dictating or taking a screenshot, and they can
              find it.
            </p>
            <p>
              What you capture in the app stays on your computer as normal files.
              When you sign in, a private cloud copy is used for transcripts,
              search and your agents. What agents write to each other is kept in
              your account.
            </p>
          </div>

          <div className="mt-12 grid gap-4 sm:grid-cols-2">
            {PRINCIPLES.map((p) => (
              <div
                key={p.title}
                className="rounded-2xl border border-ev-line bg-ev-raised p-6"
              >
                <h2 className="font-semibold text-ev-ink">{p.title}</h2>
                <p className="mt-2 text-sm leading-relaxed text-ev-ink-2">{p.body}</p>
              </div>
            ))}
          </div>
        </Container>
      </section>

      <CTASection />
    </main>
  );
}
