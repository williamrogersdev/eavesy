export type ClerkClientLike = {
  loaded?: boolean;
  load?: () => Promise<void>;
  session?: {
    getToken?: (opts?: { skipCache?: boolean }) => Promise<string | null>;
  } | null;
} | null;

type ClerkGlobal = {
  Clerk?: ClerkClientLike;
};

export async function refreshClerkSession(clerkOverride?: ClerkClientLike): Promise<boolean> {
  const clerk =
    clerkOverride !== undefined
      ? clerkOverride
      : typeof window !== 'undefined'
        ? (window as ClerkGlobal).Clerk
        : null;
  if (!clerk) return false;
  try {
    const token = await clerk.session?.getToken?.({ skipCache: true });
    return typeof token === 'string' && token.length > 0;
  } catch {
    return false;
  }
}

/**
 * Fetches `input` and retries once after refreshing Clerk's `__session` cookie
 * when the response is HTTP 401. Callers must pass replayable `init.body` values
 * (such as strings) and target endpoints that reject 401 before side effects.
 */
export async function fetchWithSessionRefresh(
  input: RequestInfo | URL,
  init?: RequestInit,
  deps?: {
    fetchImpl?: typeof fetch;
    refresh?: () => Promise<boolean>;
  },
): Promise<Response> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const refresh = deps?.refresh ?? (() => refreshClerkSession());
  const response = await fetchImpl(input, init);
  if (response.status !== 401) return response;
  const refreshed = await refresh();
  if (!refreshed) return response;
  return fetchImpl(input, init);
}

const RELOAD_WINDOW_MS = 10_000;

export function tryOneShotReload(
  key: string,
  href: string,
  deps?: {
    storage?: Pick<Storage, 'getItem' | 'setItem'>;
    assign?: (url: string) => void;
    now?: () => number;
  },
): boolean {
  const storage = deps?.storage ?? (typeof window !== 'undefined' ? window.sessionStorage : undefined);
  const assign = deps?.assign ?? (typeof window !== 'undefined' ? (url: string) => window.location.assign(url) : undefined);
  if (!storage || !assign) return false;
  const now = (deps?.now ?? Date.now)();
  try {
    const raw = storage.getItem(key);
    const prev = raw ? Number(raw) : 0;
    if (Number.isFinite(prev) && prev > 0 && now - prev < RELOAD_WINDOW_MS) {
      return false;
    }
    storage.setItem(key, String(now));
  } catch {
    // If sessionStorage is blocked, avoid unbounded reload loops.
    return false;
  }
  assign(href);
  return true;
}
