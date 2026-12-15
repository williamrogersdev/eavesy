import { createFileRoute, notFound } from '@tanstack/react-router';
import { ArrowRight, Check } from 'lucide-react';
import { Link } from '@/components/ui/app-link';
import { FEATURE_PAGES, getFeature } from '@/content/features';
import {
  Breadcrumbs,
  CTASection,
  Container,
  PageHero,
} from '@/components/marketing/page-chrome';
import { JsonLd, faqSchema } from '@/components/seo/json-ld';
import { siteConfig } from '@/lib/site';
import { seoHead } from '@/lib/seo-head';
import { ContentSupplement } from '@/components/marketing/content-supplement';

export const Route = createFileRoute('/(marketing)/features/$slug')({
  loader: ({ params }) => {
    const feature = getFeature(params.slug);
    if (!feature) throw notFound();
    return { slug: feature.slug };
  },
  head: ({ loaderData }) => {
    const feature = loaderData ? getFeature(loaderData.slug) : undefined;
    return feature
      ? seoHead({
          title: feature.title,
          description: feature.description,
          path: `/features/${feature.slug}`,
        })
      : {};
  },
  component: FeatureDetailPage,
});

function FeatureDetailPage() {
  const { slug } = Route.useLoaderData();
  const feature = getFeature(slug);
  if (!feature) throw notFound();

  const related = (feature.related ?? [])
    .map((s) => FEATURE_PAGES.find((f) => f.slug === s))
    .filter((f): f is NonNullable<typeof f> => Boolean(f));

  return (
    <main className="flex flex-1 flex-col">
      {slug === 'dictation' && (
        <section className="border-t border-ev-line px-6 py-12">
          <Container className="max-w-3xl">
            <h2 className="text-2xl font-extrabold tracking-tight text-ev-ink">Try a change by voice</h2>
            <p className="mt-3 leading-relaxed text-ev-ink-2">
              Hold ⌘⇧D and say “Move Settings to the bottom of the sidebar. Leave mobile unchanged.”
              Try it with <Link className="underline" href="/guides/voice-typing-for-codex">Codex</Link> or{' '}
              <Link className="underline" href="/guides/voice-dictation-for-claude-code">Claude Code</Link>.
            </p>
            <figure className="mt-6">
              <video controls playsInline preload="metadata" width={1440} height={900}
                className="w-full rounded-2xl border border-ev-line" aria-label="Eavesy Voice example with Codex">
                <source src="/resources/examples/eavesy-voice.mp4" type="video/mp4" />
                <track kind="captions" srcLang="en" label="English" src="/resources/examples/eavesy-voice.vtt" />
              </video>
              <figcaption className="mt-2 text-sm text-ev-ink-2">
                This 30-second recording shows the Eavesy review panel with synthetic speech and a sample design note.
                Watch the browser update as the CSS changes. Pauses are trimmed.
                See the <a className="underline" href="https://github.com/williamrogersdev/eavesy/tree/main/desktop/bench/voice/studio">sample prompt, CSS change and mobile checks</a>.
              </figcaption>
            </figure>
            <h3 className="mt-8 font-semibold text-ev-ink">Would you pay $10 a month for Voice Pro?</h3>
            <p className="mt-2 leading-relaxed text-ev-ink-2">
              Local dictation, spellings and prompt formatting are free. We’re exploring an optional
              plan for premium cloud transcription, cross-device writing preferences and advanced agent workflows.
              There’s no subscription to start today.
            </p>
            <a className="mt-3 inline-block font-semibold text-ev-coat underline"
              href={`mailto:${siteConfig.contactEmail}?subject=Eavesy%20Voice%20Pro%20at%20%2410%20per%20month`}>
              Tell us what would make it worthwhile
            </a>
          </Container>
        </section>
      )}

      {feature.faqs && feature.faqs.length > 0 && (
        <JsonLd schema={faqSchema(feature.faqs)} />
      )}

      <PageHero
        eyebrow={feature.availability === 'coming-soon' ? `${feature.eyebrow} · Coming soon` : feature.eyebrow}
        title={feature.title}
        description={feature.intro}
      >
        <Breadcrumbs
          items={[
            { name: 'Home', path: '/' },
            { name: 'Features', path: '/features' },
            { name: feature.name, path: `/features/${feature.slug}` },
          ]}
        />
      </PageHero>

      <section className="px-6 py-16">
        <Container>
          <div className="grid gap-4 sm:grid-cols-2">
            {feature.highlights.map((h) => (
              <div
                key={h.title}
                className="rounded-2xl border border-ev-line bg-ev-raised p-6"
              >
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 flex h-6 w-6 flex-none items-center justify-center rounded-full bg-ev-coat-soft text-ev-coat">
                    <Check className="h-3.5 w-3.5" strokeWidth={3} />
                  </span>
                  <div>
                    <h2 className="font-semibold text-ev-ink">{h.title}</h2>
                    <p className="mt-1.5 text-sm leading-relaxed text-ev-ink-2">
                      {h.body}
                    </p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Container>
      </section>

      {feature.faqs && feature.faqs.length > 0 && (
        <section className="border-t border-ev-line px-6 py-16">
          <Container className="max-w-3xl">
            <h2 className="text-2xl font-extrabold tracking-tight text-ev-ink">
              Frequently asked
            </h2>
            <dl className="mt-8 divide-y divide-ev-line">
              {feature.faqs.map((f) => (
                <div key={f.q} className="py-5">
                  <dt className="font-medium text-ev-ink">{f.q}</dt>
                  <dd className="mt-2 text-sm leading-relaxed text-ev-ink-2">{f.a}</dd>
                </div>
              ))}
            </dl>
          </Container>
        </section>
      )}

      {related.length > 0 && (
        <section className="border-t border-ev-line px-6 py-16">
          <Container>
            <h2 className="text-sm font-semibold text-ev-ink-2">
              Related features
            </h2>
            <div className="mt-6 grid gap-4 sm:grid-cols-3">
              {related.map((r) => {
                const Icon = r.icon;
                return (
                  <Link
                    key={r.slug}
                    href={`/features/${r.slug}`}
                    className="group flex items-center gap-3 rounded-xl border border-ev-line bg-ev-raised p-4 transition hover:border-ev-line-strong hover:bg-ev-well"
                  >
                    <span className="flex h-9 w-9 flex-none items-center justify-center rounded-lg bg-ev-coat-soft text-ev-coat">
                      <Icon className="h-4 w-4" />
                    </span>
                    <span className="text-sm font-medium text-ev-ink">{r.name}</span>
                    <ArrowRight className="ml-auto h-4 w-4 text-ev-ink-2 transition group-hover:text-ev-coat" />
                  </Link>
                );
              })}
            </div>
          </Container>
        </section>
      )}

      <ContentSupplement collection="feature-details" slug={feature.slug} />
      <CTASection />
    </main>
  );
}
