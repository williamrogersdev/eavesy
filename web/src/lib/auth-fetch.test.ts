import { expect, test } from 'bun:test';
import { fetchWithSessionRefresh } from './auth-fetch';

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
