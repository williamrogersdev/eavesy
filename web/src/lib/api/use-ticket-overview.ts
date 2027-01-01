'use client';

import { createResource } from './shared-resource';
import type { taskOverview } from '@/server/agent-tasks';

export type TicketOverview = Awaited<ReturnType<typeof taskOverview>>;
export type OverviewTicket = TicketOverview['working'][number] & { waiting_on?: string | null };

/** Every project's tickets by where they stand, shared by Home and the sidebar. */
export const ticketOverview = createResource('/api/agent-tasks?view=overview', (value) => value as TicketOverview);
