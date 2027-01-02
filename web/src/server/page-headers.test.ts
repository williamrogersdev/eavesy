import { expect, test } from 'bun:test';
import { withPageHeaders } from '@/server/page-headers';

const page = (init?: ResponseInit, at = 'https://eavesy.example/app') => withPageHeaders(new Response('<p>hi</p>', init), new URL(at));

test('no page can be framed by another site', () => {
  const { headers } = page();
  expect(headers.get('x-frame-options')).toBe('DENY');
  expect(headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
});

test('keeps the page as it was, and what it set itself', async () => {
  const response = page({
    status: 404,
    headers: { 'content-type': 'text/html', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'" },
  });
  expect(response.status).toBe(404);
  expect(await response.text()).toBe('<p>hi</p>');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('content-security-policy')).toBe("default-src 'none', base-uri 'self'; object-src 'none'; frame-ancestors 'none'");
});

test('asks for HTTPS only where it is used', () => {
  expect(page().headers.get('strict-transport-security')).toBe('max-age=31536000');
  expect(page(undefined, 'http://localhost:3000/app').headers.has('strict-transport-security')).toBe(false);
});

test('a redirect still redirects', () => {
  const response = withPageHeaders(Response.redirect('https://eavesy.example/sign-in', 302), new URL('https://eavesy.example/app'));
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('https://eavesy.example/sign-in');
});
