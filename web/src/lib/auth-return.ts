const CLERK_INTERNAL_PARAMS = [
  '__clerk_handshake',
  '__clerk_handshake_nonce',
  '__clerk_db_jwt',
  '__clerk_synced',
  '__clerk_hs_reason',
  '__clerk_help',
  '__clerk_redirect_url',
  '__clerk_status',
] as const;

export function appReturnPath(value: unknown, fallback = '/app'): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || Array.from(value).some((character) => character === '\\' || character.charCodeAt(0) <= 32)) return fallback;
  try {
    const url = new URL(value, 'https://eavesy.com');
    if (url.origin !== 'https://eavesy.com' || (url.pathname !== '/app' && !url.pathname.startsWith('/app/') && url.pathname !== '/connect/mac' && url.pathname !== '/connect/mcp')) return fallback;
    for (const key of CLERK_INTERNAL_PARAMS) {
      url.searchParams.delete(key);
    }
    return url.pathname + url.search + url.hash;
  } catch { return fallback; }
}
