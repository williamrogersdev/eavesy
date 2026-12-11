import { createFileRoute } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { Download, FolderOpen } from 'lucide-react';
import { GithubMark } from '@/components/github-mark';
import { Bubble, Mascot } from '@/components/launcher/ui';
import { LauncherPreview } from '@/components/marketing/launcher-preview';
import { Link } from '@/components/ui/app-link';
import { seoHead } from '@/lib/seo-head';
import { siteConfig } from '@/lib/site';
import { objectExists } from '@/server/r2';
import { linuxPackage } from '@/lib/linux-package-name';

const checkDownloadAvailable = createServerFn({ method: 'GET' }).handler(async () => {
  const keys = [linuxPackage('deb'), linuxPackage('appimage')].flatMap((found) => (found ? [found.key] : []));
  return { available: (await Promise.all(keys.map(objectExists))).every(Boolean) };
});

export const Route = createFileRoute('/(marketing)/download/linux')({
  loader: async () => checkDownloadAvailable(),
  head: () =>
    seoHead({
      title: 'Download Eavesy for Linux',
      description: 'Free and open source for Linux. Talk, record meetings and your screen, and keep it all as Markdown your AI can use.',
      path: '/download/linux',
    }),
  component: DownloadLinuxPage,
});

function DownloadLinuxPage() {
  const { available } = Route.useLoaderData();
  return (
    <main>
      <section className="ev-roofline">
        <div className="mx-auto grid max-w-6xl items-center gap-12 px-6 pb-20 pt-14 lg:grid-cols-[1.05fr_1fr] lg:pt-20">
          <div>
            <div className="flex items-end gap-3">
              <Mascot size={64} state="idle" />
              <Bubble tail="left" className="mb-4">Hi! I live in your top bar.</Bubble>
            </div>
            <h1 className="mt-6 text-balance font-round text-4xl font-extrabold tracking-tight text-ev-ink sm:text-5xl">Eavesy for Linux</h1>
            <p className="mt-4 max-w-lg text-lg leading-relaxed text-ev-ink-2">
              Talk, record a meeting or your screen, grab a screenshot. Everything lands as Markdown on your computer, ready to paste to your AI. Free and open source.
            </p>
            <div className="mt-8">
              {available ? (
                <div className="flex flex-wrap items-center gap-3">
                  <a
                    href="/api/downloads/linux/deb"
                    className="inline-flex h-12 items-center gap-2.5 rounded-full bg-ev-brand px-6 font-round text-base font-bold text-ev-on-brand shadow-[var(--ev-e-2)] transition hover:bg-ev-brand-hover active:scale-[0.98]"
                  >
                    <Download className="h-5 w-5" /> Ubuntu or Debian (.deb)
                  </a>
                  <a
                    href="/api/downloads/linux/appimage"
                    className="inline-flex h-12 items-center gap-2 rounded-full px-5 font-round text-sm font-bold text-ev-ink shadow-[inset_0_0_0_1px_var(--ev-line-strong)] transition hover:bg-[var(--ev-hover)]"
                  >
                    Any other Linux (AppImage)
                  </a>
                </div>
              ) : (
                <p className="max-w-md rounded-[var(--ev-r-pop)] bg-ev-well px-4 py-3 text-sm text-ev-ink-2">
                  The first Linux release is on its way. Until it’s here, you can{' '}
                  <a href={siteConfig.github} className="font-semibold text-ev-coat underline underline-offset-2">build it from source</a> or use the{' '}
                  <Link href="/app/record" className="font-semibold text-ev-coat underline underline-offset-2">web recorder</Link>.
                </p>
              )}
              <p className="mt-3 font-round text-[13px] font-semibold text-ev-ink-3">64-bit Intel or AMD · Ubuntu 22.04, Debian 12 or newer · Updates itself</p>
            </div>
          </div>
          <div className="relative">
            <LauncherPreview linux />
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-6 py-16">
        <h2 className="font-round text-2xl font-extrabold text-ev-ink">Up and running in a minute</h2>
        <ol className="mt-6 grid gap-4 md:grid-cols-4">
          {STEPS.map((step, i) => (
            <li key={step.title} className="rounded-[var(--ev-r-panel)] bg-ev-raised p-5 shadow-[0_0_0_1px_var(--ev-line),var(--ev-e-2)]">
              <span className="grid h-7 w-7 place-items-center rounded-full bg-ev-coat-soft font-round text-sm font-extrabold text-ev-coat">{i + 1}</span>
              <h3 className="mt-3 font-round text-[15px] font-bold text-ev-ink">{step.title}</h3>
              <p className="mt-1 text-sm leading-relaxed text-ev-ink-2">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="bg-ev-well">
        <div className="mx-auto max-w-6xl px-6 py-16">
          <h2 className="font-round text-2xl font-extrabold text-ev-ink">Good to know</h2>
          <ul className="mt-6 grid gap-4 md:grid-cols-3">
            {NOTES.map((note) => (
              <li key={note.title} className="rounded-[var(--ev-r-panel)] bg-ev-raised p-5 shadow-[var(--ev-e-2)]">
                <h3 className="font-round text-[15px] font-bold text-ev-ink">{note.title}</h3>
                <p className="mt-1 text-sm leading-relaxed text-ev-ink-2">{note.body}</p>
              </li>
            ))}
          </ul>
          <p className="mt-8 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-ev-ink-2">
            <span className="inline-flex items-center gap-1.5"><FolderOpen className="h-4 w-4" /> Saved under ~/Eavesy as plain Markdown and audio</span>
            <span className="inline-flex items-center gap-1.5"><GithubMark className="h-3.5 w-3.5" /> Apache-2.0, <a href={siteConfig.github} className="font-semibold text-ev-coat underline underline-offset-2">on GitHub</a></span>
          </p>
        </div>
      </section>

      <div className="py-10 text-center text-sm text-ev-ink-2">
        On a Mac? <Link href="/download/mac" className="font-semibold text-ev-coat underline underline-offset-2">Get the Mac app</Link>.
      </div>
    </main>
  );
}

const STEPS = [
  { title: 'Install', body: 'Open the .deb with App Center or run sudo apt install ./Eavesy.deb. An AppImage needs no install: allow it to run as a program, then open it.' },
  { title: 'Sign in', body: 'Setup opens eavesy.com to sign in or create an account, for cloud transcripts, briefs and sync.' },
  { title: 'Agree to the shortcuts', body: 'Your desktop shows the keys Eavesy would like and asks once. You can change any of them.' },
  { title: 'Press Super+Shift+E', body: 'Opens Eavesy from anywhere. Super+Shift+D starts Talk and types where your cursor is.' },
];

const NOTES = [
  { title: 'Your desktop asks first', body: 'Sharing the screen and typing into other apps go through your desktop’s own questions. It remembers a whole screen you shared, so it asks once.' },
  { title: 'Transcripts come from the cloud', body: 'There is no on-device speech recognition on Linux yet, so words appear once you are signed in. Recording works without an account.' },
  { title: 'Made on GNOME', body: 'Eavesy is tested on Ubuntu with GNOME and Wayland. Shortcuts from any app need GNOME 48, KDE Plasma 6 or an X11 session.' },
];
