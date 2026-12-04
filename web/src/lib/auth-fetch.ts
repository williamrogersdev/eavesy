type ClerkGlobal = {
  Clerk?: {
    loaded?: boolean;
    load?: () => Promise<void>;
    session?: {
      getToken?: (opts?: { skipCache?: boolean }) => Promise<string | null>;
    } | null;
  } | null;
};

export async function refreshClerkSession(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const clerk = (window as ClerkGlobal).Clerk;
  if (!clerk) return false;
  try {
    const token = await clerk.session?.getToken?.({ skipCache: true });
    return typeof token === 'string' && token.length > 0;
  } catch {
    return false;
  }
}

export async function fetchWithSessionRefresh(
  input: RequestInfo | URL,
  init?: RequestInit,
  deps?: {
    fetchImpl?: typeof fetch;
    refresh?: () => Promise<boolean>;
  },
): Promise<Response> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const refresh = deps?.refresh ?? refreshClerkSession;
  const response = await fetchImpl(input, init);
  if (response.status !== 401) return response;
  const refreshed = await refresh();
  if (!refreshed) return response;
  return fetchImpl(input, init);
}

const RELOAD_WINDOW_MS = 10_000;

export function tryOneShotReload(key: string, href: string): boolean {
  if (typeof window === 'undefined') return false;
  const now = Date.now();
  try {
    const raw = window.sessionStorage.getItem(key);
    const prev = raw ? Number(raw) : 0;
    if (Number.isFinite(prev) && prev > 0 && now - prev < RELOAD_WINDOW_MS) {
      return false;
    }
    window.sessionStorage.setItem(key, String(now));
  } catch {
    // If sessionStorage is blocked, avoid unbounded reload loops.
    return false;
  }
  window.location.assign(href);
  return true;
}
