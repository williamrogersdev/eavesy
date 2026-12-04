import { createFileRoute } from '@tanstack/react-router';
import { SignUp, useAuth } from '@clerk/tanstack-react-start';
import { useEffect, useState } from 'react';
import { appReturnPath } from '@/lib/auth-return';
import { AuthFrame, AuthUnavailable } from '@/components/auth/auth-frame';
import {
  AlreadySignedIn,
  AuthLoadError,
  AuthLoading,
  useClerkReadyState,
} from '@/components/auth/clerk-auth-surface';

export const Route = createFileRoute('/sign-up/$')({
  validateSearch: (search: Record<string, unknown>) => ({
    redirect_url: typeof search.redirect_url === 'string' ? search.redirect_url : undefined,
  }),
  head: () => ({
    meta: [
      { title: 'Sign up' },
      { name: 'robots', content: 'noindex, nofollow' },
    ],
  }),
  component: SignUpPage,
});

function SignUpPage() {
  if (!import.meta.env.VITE_CLERK_PUBLISHABLE_KEY) {
    return <AuthUnavailable action="create an account" />;
  }
  return <ConfiguredSignUpPage />;
}

function ConfiguredSignUpPage() {
  const { redirect_url } = Route.useSearch();
  const redirectUrl = appReturnPath(redirect_url);
  const { _splat } = Route.useParams();
  const { isLoaded, isSignedIn } = useAuth();
  const { state: clerkState, slow } = useClerkReadyState();
  const [startedSignedOut, setStartedSignedOut] = useState(() => isLoaded && !isSignedIn);

  useEffect(() => {
    if (isLoaded && !isSignedIn) setStartedSignedOut(true);
  }, [isLoaded, isSignedIn]);

  useEffect(() => {
    if (!startedSignedOut || !isSignedIn || _splat) return;
    const timer = window.setTimeout(() => {
      window.location.assign(redirectUrl);
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [startedSignedOut, isSignedIn, _splat, redirectUrl]);

  const showAlreadySignedIn = isLoaded && isSignedIn && !_splat && !startedSignedOut;

  return (
    <AuthFrame>
      {showAlreadySignedIn ? (
        <AlreadySignedIn href={redirectUrl} />
      ) : clerkState === 'error' ? (
        <AuthLoadError action="sign up" />
      ) : clerkState !== 'ready' ? (
        <AuthLoading label="Preparing your workspace…" slow={slow} />
      ) : (
        <SignUp
          forceRedirectUrl={redirectUrl}
          signInForceRedirectUrl={redirectUrl}
        />
      )}
    </AuthFrame>
  );
}
