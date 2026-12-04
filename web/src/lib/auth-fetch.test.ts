import { expect, test } from 'bun:test';
import { fetchWithSessionRefresh, refreshClerkSession, tryOneShotReload } from './auth-fetch';

test('returns 200 without calling refresh', async () => {
  let calls = 0;
  let refreshed = 0;
  const response = await fetchWithSessionRefresh('/api/me', undefined, {
    fetchImpl: async () => {
      calls += 1;
      return new Response('ok', { status: 200 });
    },
    refresh: async () => {
      refreshed += 1;
      return true;
    },
  });
  expect(response.status).toBe(200);
  expect(calls).toBe(1);
  expect(refreshed).toBe(0);
});

test('refreshes once and retries on 401 when refresh succeeds', async () => {
  let calls = 0;
  let refreshed = 0;
  const response = await fetchWithSessionRefresh('/api/devices/pair', undefined, {
    fetchImpl: async () => {
      calls += 1;
      return new Response(calls === 1 ? 'unauthenticated' : 'ok', {
        status: calls === 1 ? 401 : 200,
      });
    },
    refresh: async () => {
      refreshed += 1;
      return true;
    },
  });
  expect(response.status).toBe(200);
  expect(calls).toBe(2);
  expect(refreshed).toBe(1);
});

test('returns second 401 without looping if retry still gets 401', async () => {
  let calls = 0;
  let refreshed = 0;
  const response = await fetchWithSessionRefresh('/api/devices/pair', undefined, {
    fetchImpl: async () => {
      calls += 1;
      return new Response('unauthenticated', { status: 401 });
    },
    refresh: async () => {
      refreshed += 1;
      return true;
    },
  });
  expect(response.status).toBe(401);
  expect(calls).toBe(2);
  expect(refreshed).toBe(1);
});

test('returns original 401 without retrying when refresh fails', async () => {
  let calls = 0;
  let refreshed = 0;
  const response = await fetchWithSessionRefresh('/api/devices/pair', undefined, {
    fetchImpl: async () => {
      calls += 1;
      return new Response('unauthenticated', { status: 401 });
    },
    refresh: async () => {
      refreshed += 1;
      return false;
    },
  });
  expect(response.status).toBe(401);
  expect(calls).toBe(1);
  expect(refreshed).toBe(1);
});

test('refreshClerkSession handles missing clerk, empty tokens, valid tokens, and rejections', async () => {
  expect(await refreshClerkSession(null)).toBe(false);
  expect(await refreshClerkSession({ session: null })).toBe(false);
  expect(
    await refreshClerkSession({ session: { getToken: async () => null } }),
  ).toBe(false);
  expect(
    await refreshClerkSession({ session: { getToken: async () => 'jwt_token_123' } }),
  ).toBe(true);
  expect(
    await refreshClerkSession({
      session: {
        getToken: async () => {
          throw new Error('network');
        },
      },
    }),
  ).toBe(false);
});

test('tryOneShotReload reloads once within window, allows after window, and handles blocked storage', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };
  const assigned: string[] = [];
  let current = 100_000;

  expect(
    tryOneShotReload('k', '/connect/mac?code=1', {
      storage,
      assign: (url) => assigned.push(url),
      now: () => current,
    }),
  ).toBe(true);
  expect(assigned).toEqual(['/connect/mac?code=1']);

  current += 5_000;
  expect(
    tryOneShotReload('k', '/connect/mac?code=1', {
      storage,
      assign: (url) => assigned.push(url),
      now: () => current,
    }),
  ).toBe(false);
  expect(assigned).toEqual(['/connect/mac?code=1']);

  current += 10_000;
  expect(
    tryOneShotReload('k', '/connect/mac?code=1', {
      storage,
      assign: (url) => assigned.push(url),
      now: () => current,
    }),
  ).toBe(true);
  expect(assigned).toEqual(['/connect/mac?code=1', '/connect/mac?code=1']);

  const brokenStorage = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('SecurityError');
    },
  };
  expect(
    tryOneShotReload('k', '/connect/mac?code=1', {
      storage: brokenStorage,
      assign: (url) => assigned.push(url),
      now: () => current,
    }),
  ).toBe(false);
  expect(assigned).toHaveLength(2);
});
