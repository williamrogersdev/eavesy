import { getDb } from '@/db/client';
import * as projectsRepo from '@/db/repo/projects';

/**
 * The project a request of the web app names: an id, `general` for what has none, or nothing for everywhere.
 * False when it is not the caller's to see.
 */
export async function placeParam(userId: string, project: string | null | undefined): Promise<{ folderId?: string | null } | false> {
  if (!project) return {};
  if (project === 'general') return { folderId: null };
  return (await projectsRepo.canUseProject(getDb(), userId, project)) ? { folderId: project } : false;
}
