import { expect, test } from 'bun:test';
import { classifyClerkNavigation, isAuthRoutePath } from './clerk-navigation';

const ORIGIN = 'https://eavesy.com';

test('isAuthRoutePath matches sign-in and sign-up routes and subpaths', () => {
  expect(isAuthRoutePath('/sign-in')).toBe(true);
  expect(isAuthRoutePath('/sign-in/sso-callback')).toBe(true);
  expect(isAuthRoutePath('/sign-up')).toBe(true);
  expect(isAuthRoutePath('/sign-up/verify-email-address')).toBe(true);
  expect(isAuthRoutePath('/connect/mac')).toBe(false);
  expect(isAuthRoutePath('/app')).toBe(false);
});

test('leaving sign-in or sign-up uses a full navigation', () => {
  expect(classifyClerkNavigation('/sign-in', '/connect/mac?code=ABC123', ORIGIN, false)).toEqual({
    kind: 'hard',
    href: 'https://eavesy.com/connect/mac?code=ABC123',
  });
  expect(
    classifyClerkNavigation('/sign-in/sso-callback', '/connect/mac?code=ABC123', ORIGIN, true),
  ).toEqual({
    kind: 'hard',
    href: 'https://eavesy.com/connect/mac?code=ABC123',
  });
  expect(classifyClerkNavigation('/sign-up', '/app', ORIGIN, false)).toEqual({
    kind: 'hard',
    href: 'https://eavesy.com/app',
  });
});

test('staying within auth routes uses SPA navigation', () => {
  expect(classifyClerkNavigation('/sign-in', '/sign-in/factor-one', ORIGIN, false)).toEqual({
    kind: 'spa',
    to: '/sign-in/factor-one',
    search: undefined,
    hash: undefined,
  });
  expect(
    classifyClerkNavigation('/sign-in', '/sign-up?redirect_url=%2Fconnect%2Fmac%3Fcode%3DABC123', ORIGIN, false),
  ).toEqual({
    kind: 'spa',
    to: '/sign-up',
    search: { redirect_url: '/connect/mac?code=ABC123' },
    hash: undefined,
  });
});

test('replacing params on the same non-auth route stays synced via SPA navigation', () => {
  expect(classifyClerkNavigation('/connect/mac', '/connect/mac?code=ABC123', ORIGIN, true)).toEqual({
    kind: 'spa',
    to: '/connect/mac',
    search: { code: 'ABC123' },
    hash: undefined,
  });
});

test('external URLs use hard navigation', () => {
  expect(
    classifyClerkNavigation('/sign-in', 'https://accounts.google.com/o/oauth2/auth', ORIGIN, false),
  ).toEqual({
    kind: 'hard',
    href: 'https://accounts.google.com/o/oauth2/auth',
  });
});

test('non-http(s) URLs are ignored as noop', () => {
  expect(classifyClerkNavigation('/sign-in', 'javascript:alert(1)', ORIGIN, false)).toEqual({
    kind: 'noop',
  });
  expect(classifyClerkNavigation('/sign-in', 'data:text/html,hi', ORIGIN, false)).toEqual({
    kind: 'noop',
  });
});
