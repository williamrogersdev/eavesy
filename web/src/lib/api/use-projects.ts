'use client';

import { isRecord } from '@/lib/json';
import { parseProject, type ProjectSummary } from './projects';
import { createResource } from './shared-resource';

/** The user's projects, shared by the sidebar, the library filter and the pickers. */
export const projectList = createResource('/api/projects', (value: unknown): ProjectSummary[] =>
  isRecord(value) && Array.isArray(value.items) ? value.items.flatMap((item) => parseProject(item) ?? []) : [],
);

export function useProjects() {
  return projectList.use();
}
