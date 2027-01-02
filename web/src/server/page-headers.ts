/**
 * The browser protections every page is served with. Pages change recordings, sharing and agents' access with one
 * click, so none may be shown inside another site's frame.
 */
const PAGE_HEADERS = {
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  // A shared page's address is its key: other sites learn the origin only.
  'referrer-policy': 'strict-origin-when-cross-origin',
} as const;

const PAGE_POLICY = "base-uri 'self'; object-src 'none'; frame-ancestors 'none'";
const HTTPS_ONLY = 'max-age=31536000';

/** Adds them to a page's response, keeping a stricter value the page set itself. */
export function withPageHeaders(response: Response, url: URL): Response {
  const page = new Response(response.body, response);
  for (const [name, value] of Object.entries(PAGE_HEADERS)) {
    if (!page.headers.has(name)) page.headers.set(name, value);
  }
  // Policies add up: a browser applies each one it is sent.
  page.headers.append('content-security-policy', PAGE_POLICY);
  if (url.protocol === 'https:') page.headers.set('strict-transport-security', HTTPS_ONLY);
  return page;
}
