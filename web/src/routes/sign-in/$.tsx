import { appReturnPath } from '@/lib/auth-return';
import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { SignIn, useAuth } from '@clerk/tanstack-react-start';
import { AuthFrame, AuthUnavailable } from '@/components/auth/auth-frame';
import {
  AlreadySignedIn,
  AuthLoadError,
  AuthLoading,
  DegradedAuthNotice,
  isConfirmedSignedOut,
  shouldShowAlreadySignedIn,
  useClerkReadyState,
} from '@/components/auth/clerk-auth-surface';

export const Route = createFileRoute('/sign-in/$')({
  validateSearch: (search: Record<string, unknown>) => ({
    redirect_url: typeof search.redirect_url === 'string' ? search.redirect_url : undefined,
  }),
  head: () => ({
    meta: [
      { title: 'Sign in' },
      { name: 'robots', content: 'noindex, nofollow' },
    ],
  }),
  component: SignInPage,
});

function SignInPage() {
  if (!import.meta.env.VITE_CLERK_PUBLISHABLE_KEY) {
    return <AuthUnavailable action="sign in" />;
  }
  return <ConfiguredSignInPage />;
}

function ConfiguredSignInPage() {
  const { redirect_url } = Route.useSearch();
  const redirectUrl = appReturnPath(redirect_url);
  const { _splat } = Route.useParams();
  const { isLoaded, isSignedIn } = useAuth();
  const { state: clerkState, slow } = useClerkReadyState();
  const [startedSignedOut, setStartedSignedOut] = useState(() =>
    isConfirmedSignedOut(isLoaded, isSignedIn),
  );

  useEffect(() => {
    if (isConfirmedSignedOut(isLoaded, isSignedIn)) setStartedSignedOut(true);
  }, [isLoaded, isSignedIn]);

  useEffect(() => {
    if (!startedSignedOut || !isSignedIn || _splat) return;
    const timer = window.setTimeout(() => {
      window.location.assign(redirectUrl);
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [startedSignedOut, isSignedIn, _splat, redirectUrl]);

  const showAlreadySignedIn = shouldShowAlreadySignedIn({
    isLoaded,
    isSignedIn,
    splat: _splat,
    startedSignedOut,
  });

  return (
    <AuthFrame>
      {showAlreadySignedIn ? (
        <AlreadySignedIn href={redirectUrl} />
      ) : clerkState === 'error' ? (
        <AuthLoadError action="sign in" />
      ) : clerkState === 'loading' ? (
        <AuthLoading label="Preparing secure sign-in…" slow={slow} />
      ) : (
        <div className="flex flex-col items-center">
          <SignIn
            forceRedirectUrl={redirectUrl}
            signUpForceRedirectUrl={redirectUrl}
          />
          {clerkState === 'degraded' ? <DegradedAuthNotice /> : null}
        </div>
      )}
    </AuthFrame>
  );
}
