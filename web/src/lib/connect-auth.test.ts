import { expect, test } from 'bun:test';
import { resolveConnectAuth, type ConnectCheckResult } from './connect-auth';

test('returns ok immediately when signed-in', async () => {
  let refreshed = 0;
  let reloaded = 0;
  const outcome = await resolveConnectAuth({
    returnTo: '/connect/mac?code=ABC123',
    reloadKey: 'k',
    isClient: true,
    check: async () => 'signed-in',
    refresh: async () => {
      refreshed += 1;
      return true;
    },
    reload: () => {
      reloaded += 1;
      return true;
    },
  });
  expect(outcome).toEqual({ kind: 'ok' });
  expect(refreshed).toBe(0);
  expect(reloaded).toBe(0);
});

test('refreshes and succeeds when initial check is signed-out but refresh recovers session', async () => {
  const checks: ConnectCheckResult[] = ['signed-out', 'signed-in'];
  let idx = 0;
  const outcome = await resolveConnectAuth({
    returnTo: '/connect/mac?code=ABC123',
    reloadKey: 'k',
    isClient: true,
    check: async () => checks[idx++] ?? 'signed-out',
    refresh: async () => true,
    reload: () => false,
  });
  expect(outcome).toEqual({ kind: 'ok' });
});

test('redirects to sign-in when check remains signed-out after refresh', async () => {
  let reloaded = 0;
  const outcome = await resolveConnectAuth({
    returnTo: '/connect/mac?code=ABC123',
    reloadKey: 'k',
    isClient: true,
    check: async () => 'signed-out',
    refresh: async () => false,
    reload: () => {
      reloaded += 1;
      return true;
    },
  });
  expect(outcome).toEqual({
    kind: 'redirect',
    href: '/sign-in?redirect_url=%2Fconnect%2Fmac%3Fcode%3DABC123',
  });
  expect(reloaded).toBe(0);
});

test('does not reload or redirect to sign-in on server-error', async () => {
  let refreshed = 0;
  let reloaded = 0;
  const outcome = await resolveConnectAuth({
    returnTo: '/connect/mac?code=ABC123',
    reloadKey: 'k',
    isClient: true,
    check: async () => 'server-error',
    refresh: async () => {
      refreshed += 1;
      return true;
    },
    reload: () => {
      reloaded += 1;
      return true;
    },
  });
  expect(outcome.kind).toBe('error');
  expect(refreshed).toBe(0);
  expect(reloaded).toBe(0);
});

test('reloads once on transport-error and stays pending, or returns error if reload window already used', async () => {
  let reloadCalled = 0;
  const pending = resolveConnectAuth({
    returnTo: '/connect/mac?code=ABC123',
    reloadKey: 'k',
    isClient: true,
    check: async () => 'transport-error',
    refresh: async () => false,
    reload: () => {
      reloadCalled += 1;
      return true;
    },
  });
  const race = await Promise.race([
    pending.then(() => 'resolved'),
    new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 20)),
  ]);
  expect(race).toBe('pending');
  expect(reloadCalled).toBe(1);

  const afterReload = await resolveConnectAuth({
    returnTo: '/connect/mac?code=ABC123',
    reloadKey: 'k',
    isClient: true,
    check: async () => 'transport-error',
    refresh: async () => false,
    reload: () => false,
  });
  expect(afterReload.kind).toBe('error');
});
