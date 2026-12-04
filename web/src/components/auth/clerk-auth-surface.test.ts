import { expect, test } from 'bun:test';
import {
  deriveClerkReadyState,
  isConfirmedSignedOut,
  shouldShowAlreadySignedIn,
} from './clerk-auth-surface';

test('deriveClerkReadyState maps loading, ready, degraded, and error statuses', () => {
  expect(deriveClerkReadyState(false, 'loading')).toBe('loading');
  expect(deriveClerkReadyState(false, undefined)).toBe('loading');
  expect(deriveClerkReadyState(true, 'ready')).toBe('ready');
  expect(deriveClerkReadyState(true, undefined)).toBe('ready');
  expect(deriveClerkReadyState(true, 'degraded')).toBe('degraded');
  expect(deriveClerkReadyState(false, 'degraded')).toBe('degraded');
  expect(deriveClerkReadyState(false, 'error')).toBe('error');
  expect(deriveClerkReadyState(true, 'error')).toBe('error');
});

test('isConfirmedSignedOut is true only when Clerk is loaded and explicitly signed out', () => {
  expect(isConfirmedSignedOut(false, undefined)).toBe(false);
  expect(isConfirmedSignedOut(false, false)).toBe(false);
  expect(isConfirmedSignedOut(true, undefined)).toBe(false);
  expect(isConfirmedSignedOut(true, true)).toBe(false);
  expect(isConfirmedSignedOut(true, false)).toBe(true);
});

test('shouldShowAlreadySignedIn handles loading, signed-in entry, signed-out transition, and sso-callback', () => {
  expect(
    shouldShowAlreadySignedIn({
      isLoaded: false,
      isSignedIn: undefined,
      splat: undefined,
      startedSignedOut: false,
    }),
  ).toBe(false);

  expect(
    shouldShowAlreadySignedIn({
      isLoaded: true,
      isSignedIn: true,
      splat: undefined,
      startedSignedOut: false,
    }),
  ).toBe(true);

  expect(
    shouldShowAlreadySignedIn({
      isLoaded: true,
      isSignedIn: false,
      splat: undefined,
      startedSignedOut: true,
    }),
  ).toBe(false);

  expect(
    shouldShowAlreadySignedIn({
      isLoaded: true,
      isSignedIn: true,
      splat: undefined,
      startedSignedOut: true,
    }),
  ).toBe(false);

  expect(
    shouldShowAlreadySignedIn({
      isLoaded: true,
      isSignedIn: true,
      splat: 'sso-callback',
      startedSignedOut: false,
    }),
  ).toBe(false);
});
