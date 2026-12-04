export function isAuthRoutePath(pathname: string): boolean {
  return (
    pathname === '/sign-in' ||
    pathname.startsWith('/sign-in/') ||
    pathname === '/sign-up' ||
    pathname.startsWith('/sign-up/')
  );
}

export type ClerkNavAction =
  | { kind: 'hard'; href: string }
  | { kind: 'replace-history'; relativeUrl: string }
  | {
      kind: 'spa';
      to: string;
      search: Record<string, string> | undefined;
      hash: string | undefined;
    };

export function classifyClerkNavigation(
  fromPathname: string,
  to: string,
  currentOrigin: string,
  replace: boolean,
): ClerkNavAction {
  const url = new URL(to, currentOrigin);
  if (url.origin !== currentOrigin) {
    return { kind: 'hard', href: url.href };
  }
  if (isAuthRoutePath(fromPathname) && !isAuthRoutePath(url.pathname)) {
    return { kind: 'hard', href: url.href };
  }
  if (replace && url.pathname === fromPathname && !isAuthRoutePath(fromPathname)) {
    return { kind: 'replace-history', relativeUrl: url.pathname + url.search + url.hash };
  }
  const searchParams = Object.fromEntries(url.searchParams);
  return {
    kind: 'spa',
    to: url.pathname,
    search: Object.keys(searchParams).length > 0 ? searchParams : undefined,
    hash: url.hash ? url.hash.slice(1) : undefined,
  };
}
