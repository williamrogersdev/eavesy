import { createFileRoute } from '@tanstack/react-router';
import { FolderOpen } from 'lucide-react';
import { ProjectPage } from '@/components/projects/project-page';
import { Link } from '@/components/ui/app-link';
import { AppAlert, AppEmptyState, AppPage, appButton } from '@/components/ui/app-page';
import { useProjects } from '@/lib/api/use-projects';
import { GENERAL } from '@/lib/projects';

/** A project's one page, by its id. `general` is what has no project. */
export const Route = createFileRoute('/app/projects/$id')({
  validateSearch: (search: Record<string, unknown>): { view?: 'log' } => (search.view === 'log' ? { view: 'log' } : {}),
  component: ProjectRoute,
});

function ProjectRoute() {
  const { id } = Route.useParams();
  const { view } = Route.useSearch();
  const { data: projects, error } = useProjects();
  const project = projects?.find((one) => one.id === id);
  if (project || id === GENERAL) return <ProjectPage key={id} id={id} project={project ?? null} projects={projects ?? []} view={view} />;
  return (
    <AppPage>
      {projects ? (
        <AppEmptyState
          icon={<FolderOpen />}
          title="This project isn’t here"
          description="It was deleted, or you are not in it. Someone who manages it can add you."
          action={<Link href="/app/projects" className={appButton('secondary', 'sm')}>All projects</Link>}
        />
      ) : error ? <AppAlert>Could not load your projects. Reload the page to try again.</AppAlert> : <p role="status" className="text-sm text-ev-ink-2">Loading…</p>}
    </AppPage>
  );
}
