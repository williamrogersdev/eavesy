import { createFileRoute, redirect } from '@tanstack/react-router';
import { Home } from '@/components/home/home';

/** What the library took here before it had its own address: links to those still open it. */
const LIBRARY_KEYS = ['filter', 'device', 'project', 'tab'] as const;

export const Route = createFileRoute('/app/')({
  validateSearch: (search: Record<string, unknown>): { new?: 'ticket'; show?: 'closed'; in?: string; filter?: string; device?: string; project?: string; tab?: string } => ({
    ...(search.new === 'ticket' ? { new: 'ticket' } : {}),
    ...(search.show === 'closed' ? { show: 'closed' } : {}),
    ...(typeof search.in === 'string' && search.in ? { in: search.in } : {}),
    ...Object.fromEntries(LIBRARY_KEYS.flatMap((key) => (typeof search[key] === 'string' && search[key] ? [[key, search[key]]] : []))),
  }),
  beforeLoad: ({ search }) => {
    if (!LIBRARY_KEYS.some((key) => search[key])) return;
    const { filter, device, project } = search;
    throw redirect({ to: '/app/library', search: { filter, device, project } as never });
  },
  component: HomePage,
});

function HomePage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return <Home creating={search.new === 'ticket'} closed={search.show === 'closed'} project={search.in} onChange={(next) => void navigate({ search: next, replace: true })} />;
}
