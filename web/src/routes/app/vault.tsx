import { createFileRoute, redirect } from '@tanstack/react-router';

/** Where the vault was before each project had a page. Agents, docs and notes link here, so it leads on to the same place. */
export const Route = createFileRoute('/app/vault')({
  validateSearch: (search: Record<string, unknown>): { view?: 'log'; project?: string } => ({
    ...(search.view === 'log' ? { view: 'log' as const } : {}),
    ...(typeof search.project === 'string' && search.project ? { project: search.project } : {}),
  }),
  beforeLoad: ({ search: { project, view } }) => {
    const search = view ? { view } : {};
    if (project) throw redirect({ to: '/app/projects/$id', params: { id: project }, search, replace: true });
    throw redirect({ to: '/app/projects', search, replace: true });
  },
});
