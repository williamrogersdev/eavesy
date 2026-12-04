import { useClerk } from '@clerk/tanstack-react-start';
import { ArrowRight, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { BrandMark } from '@/components/brand-mark';
import { appButton } from '@/components/ui/app-page';

export type ClerkReadyState = 'loading' | 'ready' | 'degraded' | 'error';

/**
 * Clerk sets `loaded: true` for both `'ready'` and `'degraded'` ("partially
 * operational") and `'error'` only when ClerkJS fails to load.
 */
export function deriveClerkReadyState(loaded: boolean, status?: string): ClerkReadyState {
  if (status === 'error') return 'error';
  if (status === 'degraded') return 'degraded';
  if (status === 'ready' || loaded) return 'ready';
  return 'loading';
}

export function isConfirmedSignedOut(
  isLoaded: boolean,
  isSignedIn: boolean | undefined,
): boolean {
  return isLoaded && isSignedIn === false;
}

export function shouldShowAlreadySignedIn(opts: {
  isLoaded: boolean;
  isSignedIn: boolean | undefined;
  splat: string | undefined;
  startedSignedOut: boolean;
}): boolean {
  return Boolean(opts.isLoaded && opts.isSignedIn === true && !opts.splat && !opts.startedSignedOut);
}

interface ClerkRuntimeSurface {
  loaded: boolean;
  status?: string;
  addOnLoaded?: (cb: () => void) => void;
  on?: (event: string, cb: (status: string) => void, opts?: { notify?: boolean }) => void;
  off?: (event: string, cb: (status: string) => void) => void;
}

export function useClerkReadyState(): { state: ClerkReadyState; slow: boolean } {
  const clerk = useClerk();
  const runtime = clerk as unknown as ClerkRuntimeSurface;
  const [state, setState] = useState<ClerkReadyState>(() =>
    deriveClerkReadyState(runtime.loaded, runtime.status),
  );
  const [timedOut, setTimedOut] = useState(false);
  const onLoadedRef = useRef<(() => void) | null>(null);
  const onLoadedSubscribedRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    const initial = deriveClerkReadyState(runtime.loaded, runtime.status);
    if (initial !== 'loading') {
      setState(initial);
      if (initial === 'ready' || initial === 'error') return;
    }

    const markReady = () => {
      if (!disposed) {
        setState((prev) => (prev === 'degraded' ? prev : 'ready'));
      }
    };
    const onStatus = (status: string) => {
      if (disposed) return;
      const next = deriveClerkReadyState(runtime.loaded, status);
      if (next !== 'loading') setState(next);
    };

    onLoadedRef.current = markReady;
    if (!onLoadedSubscribedRef.current) {
      onLoadedSubscribedRef.current = true;
      runtime.addOnLoaded?.(() => onLoadedRef.current?.());
    }
    runtime.on?.('status', onStatus, { notify: true });

    const timer = window.setTimeout(() => {
      if (!disposed) setTimedOut(true);
    }, 10_000);

    return () => {
      disposed = true;
      onLoadedRef.current = null;
      window.clearTimeout(timer);
      runtime.off?.('status', onStatus);
    };
  }, [runtime]);

  return { state, slow: state === 'loading' && timedOut };
}

export function AuthLoading({ label, slow = false }: { label: string; slow?: boolean }) {
  return (
    <div className="flex flex-col items-center gap-3 text-center text-ev-ink-2">
      <BrandMark size={40} />
      <Loader2 className="h-6 w-6 animate-spin" />
      <span className="text-sm">{label}</span>
      {slow ? (
        <div className="mt-2 flex flex-col items-center gap-2">
          <p className="text-xs text-ev-ink-3">Taking longer than usual?</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className={appButton('secondary')}
          >
            Reload page
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function DegradedAuthNotice() {
  return (
    <p role="status" className="mt-3 text-center text-xs text-ev-ink-2">
      Sign-in may be slower than usual.{' '}
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="font-semibold text-ev-coat underline underline-offset-2"
      >
        Reload page
      </button>
    </p>
  );
}

export function AuthLoadError({ action }: { action: 'sign in' | 'sign up' }) {
  return (
    <div className="w-full max-w-md rounded-[20px] bg-ev-raised p-6 text-center shadow-[0_0_0_1px_var(--ev-line),var(--ev-e-2)] sm:p-8">
      <BrandMark size={44} className="mx-auto" />
      <h1 className="mt-5 font-round text-xl font-extrabold">Couldn’t load {action}</h1>
      <p className="mt-2 text-sm leading-relaxed text-ev-ink-2">
        Something prevented the {action} form from loading. Reload the page to try again.
      </p>
      <div className="mt-6 flex justify-center">
        <button
          type="button"
          onClick={() => window.location.reload()}
          className={appButton('primary')}
        >
          Reload page
        </button>
      </div>
    </div>
  );
}

export function AlreadySignedIn({ href }: { href: string }) {
  const connecting = href.startsWith('/connect/mcp');
  const pairing = !connecting && (href.includes('pair=') || href.startsWith('/connect/mac'));
  return (
    <div className="flex w-full max-w-sm flex-col items-center gap-4 rounded-2xl border border-ev-line bg-ev-paper p-8 text-center shadow-[var(--ev-e-2)]">
      <BrandMark size={40} />
      <h1 className="text-lg font-semibold">You&apos;re already signed in</h1>
      <p className="text-sm text-ev-ink-2">
        {pairing
          ? 'Continue to approve the Mac that’s waiting to pair.'
          : connecting
            ? 'Continue to connect your AI assistant to Eavesy.'
            : 'Head to your dashboard to start capturing context.'}
      </p>
      <a
        href={href}
        className="inline-flex items-center gap-2 rounded-full bg-ev-brand px-5 py-2.5 font-round text-sm font-bold text-ev-on-brand shadow-[var(--ev-e-2)] hover:bg-ev-brand-hover"
      >
        {pairing ? 'Continue pairing' : connecting ? 'Continue connecting' : 'Go to your dashboard'}
        <ArrowRight className="h-4 w-4" />
      </a>
    </div>
  );
}
