import { createFileRoute } from '@tanstack/react-router';
import { getD1 } from '@/db/client';
import { assistantComputer } from '@/server/assistant-computer';
import { resolveIngestActor } from '@/server/device-auth';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { computer, type ComputerEnv } from '@/server/cloud-computer';
import { consumeRateLimit } from '@/server/rate-limit-store';

export const Route = createFileRoute('/api/assistant/computer')({
  server: { handlers: { POST: ({ request }) => assistantComputer(request, {
    actor: resolveIngestActor,
    admit: async policy => (await consumeRateLimit(getD1(), policy)).allowed,
    send: (owner, command) => computer(getCloudflareContext<ComputerEnv>().env, owner, command),
  }) } },
});
