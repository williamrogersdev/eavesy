import { useEffect, useState } from 'react';
import { Link } from '@/components/ui/app-link';
import { Apple, Download } from 'lucide-react';
import { isLinuxDesktop } from '@/lib/visitor-platform';
import { cn } from '@/lib/utils';

export const DOWNLOAD_HREF = '/download/mac?start=1';

const PRIMARY =
  'inline-flex items-center justify-center gap-2 rounded-full bg-ev-brand px-5 py-2.5 font-round text-sm font-bold text-ev-on-brand shadow-[var(--ev-e-2)] transition duration-150 hover:bg-ev-brand-hover active:scale-[0.97]';

export function DownloadButton({
  className,
  label,
}: {
  className?: string;
  label?: string;
}) {
  // The page is the same for everyone until it runs: the button then follows the computer it's on.
  const [linux, setLinux] = useState(false);
  useEffect(() => setLinux(isLinuxDesktop(navigator.userAgent)), []);
  const Icon = linux ? Download : Apple;
  return (
    <Link href={linux ? '/download/linux' : DOWNLOAD_HREF} className={cn(PRIMARY, className)}>
      <Icon className="h-4 w-4" />
      {label ?? (linux ? 'Download for Linux' : 'Download for Mac')}
    </Link>
  );
}

export function GradientButton({
  href,
  children,
  className,
}: {
  href: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Link href={href} className={cn(PRIMARY, className)}>
      {children}
    </Link>
  );
}

export function SecondaryButton({
  href,
  children,
  className,
}: {
  href: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Link
      href={href}
      className={cn(
        'inline-flex items-center justify-center gap-2 rounded-full px-5 py-2.5 font-round text-sm font-bold text-ev-ink shadow-[inset_0_0_0_1px_var(--ev-line-strong)] transition duration-150 hover:bg-ev-well active:scale-[0.97]',
        className,
      )}
    >
      {children}
    </Link>
  );
}

export function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-ev-coat-soft px-3 py-1 font-round text-xs font-bold text-ev-coat">
      {children}
    </span>
  );
}
