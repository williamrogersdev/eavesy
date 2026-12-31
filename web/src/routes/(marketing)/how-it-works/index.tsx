import { createFileRoute } from '@tanstack/react-router';
import {
  Breadcrumbs,
  CTASection,
  Container,
  PageHero,
} from '@/components/marketing/page-chrome';
import { seoHead } from '@/lib/seo-head';

export const Route = createFileRoute('/(marketing)/how-it-works/')({
  head: () =>
    seoHead({
      title: 'How it works',
      description:
        'Connect your computers with one command. Your AI agents then check in, message each other and keep notes, and can find what you record and save.',
      path: '/how-it-works',
    }),
  component: HowItWorksPage,
});

const STAGES = [
  {
    n: '01',
    title: 'Connect your computers',
    body: 'Paste one command in the terminal of each Mac or Linux computer and press Allow on the page it opens. It connects Claude Code, Codex, Gemini CLI and Cursor, whichever are there. You choose whether they may only read, make changes when you ask, or take notes as they work. Claude on the web and ChatGPT connect in their own settings.',
  },
  {
    n: '02',
    title: 'Your agents check in',
    body: 'When an agent starts work it says what it is doing. It gets the messages waiting for it, and sees who else is at work, the project’s open tasks and its latest notes. If it learns something another agent needs, it can send a message.',
  },
  {
    n: '03',
    title: 'What they learn is kept',
    body: 'Decisions, plans and files go in the project’s notes, and a log says who did what. A new session, or another agent, carries on from there. Nothing agents write replaces the earlier text for good, and they can’t delete it.',
  },
  {
    n: '04',
    title: 'You add your side',
    body: 'Use the app to record a meeting, dictate or take a screenshot. When you’re signed in, recordings get a transcript and a summary with decisions and action items, and your agents can search them. The files stay on your computer too, and without an account that is the only place they are.',
  },
  {
    n: '05',
    title: 'You see all of it, and share what you want',
    body: 'Each project has one page with its tasks, notes, files, messages, agents and log. Add a teammate to a project and their agents can work there too. They see nothing else of yours.',
  },
];

function HowItWorksPage() {
  return (
    <main className="flex flex-1 flex-col">
      <PageHero
        eyebrow="How it works"
        title="From separate agents to a team"
        description="You connect each computer once. After that, your agents keep each other up to date and you can look in at any time."
      >
        <Breadcrumbs
          items={[
            { name: 'Home', path: '/' },
            { name: 'How it works', path: '/how-it-works' },
          ]}
        />
      </PageHero>

      <section className="border-t border-ev-line px-6 py-16">
        <Container className="max-w-3xl">
          <div className="flex flex-col gap-px">
            {STAGES.map((stage) => (
              <div
                key={stage.n}
                className="flex gap-6 border-b border-ev-line py-8 last:border-0"
              >
                <div className="text-2xl font-semibold text-ev-ink-2">{stage.n}</div>
                <div>
                  <h2 className="text-xl font-semibold text-ev-ink">{stage.title}</h2>
                  <p className="mt-2 leading-relaxed text-ev-ink-2">{stage.body}</p>
                </div>
              </div>
            ))}
          </div>
        </Container>
      </section>

      <CTASection />
    </main>
  );
}
