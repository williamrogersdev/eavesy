import { createFileRoute } from '@tanstack/react-router';
import { ArrowRight } from 'lucide-react';
import { Link } from '@/components/ui/app-link';
import { FEATURE_PAGES } from '@/content/features';
import {
  Breadcrumbs,
  CTASection,
  Container,
  PageHero,
} from '@/components/marketing/page-chrome';
import { seoHead } from '@/lib/seo-head';

export const Route = createFileRoute('/(marketing)/features/')({
  head: () =>
    seoHead({
      title: 'Features',
      description:
        'Let your AI agents message each other, share projects and keep notes. Record meetings, dictate, take screenshots and search it all.',
      path: '/features',
    }),
  component: FeaturesPage,
});

function FeaturesPage() {
  return (
    <main className="flex flex-1 flex-col">
      <PageHero
        eyebrow="Features"
        title="What you and your agents can do"
        description="Your agents work together and keep what they learn. You talk, record and save as you go, and they can find it. Here’s how each part works."
      >
        <Breadcrumbs
          items={[
            { name: 'Home', path: '/' },
            { name: 'Features', path: '/features' },
          ]}
        />
      </PageHero>

      <section className="px-6 py-16">
        <Container>
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURE_PAGES.map((feature) => {
              const Icon = feature.icon;
              return (
                <Link
                  key={feature.slug}
                  href={`/features/${feature.slug}`}
                  className="group flex flex-col rounded-2xl border border-ev-line bg-ev-raised p-6 transition hover:border-ev-line-strong hover:bg-ev-well"
                >
                  <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-ev-coat-soft text-ev-coat">
                    <Icon className="h-5 w-5" />
                  </span>
                  <h2 className="mt-5 text-lg font-semibold text-ev-ink">
                    {feature.name}
                  </h2>
                  {feature.availability === 'coming-soon' ? (
                    <span className="mt-2 w-fit rounded-full border border-ev-line bg-ev-well px-2.5 py-1 text-[11px] font-semibold text-ev-ink-2">
                      Coming soon
                    </span>
                  ) : null}
                  <p className="mt-2 flex-1 text-sm leading-relaxed text-ev-ink-2">
                    {feature.description}
                  </p>
                  <span className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-ev-coat transition group-hover:gap-2">
                    Learn more <ArrowRight className="h-4 w-4" />
                  </span>
                </Link>
              );
            })}
          </div>
        </Container>
      </section>

      <CTASection />
    </main>
  );
}
