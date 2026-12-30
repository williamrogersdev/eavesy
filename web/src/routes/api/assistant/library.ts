import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import { readJson } from '@/server/assistant';
import {
  assistantLibraryRequestSchema,
  LibraryInputError,
  LibraryNotFoundError,
  runLibraryAction,
} from '@/server/assistant-library';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { resolveIngestActor } from '@/server/device-auth';
import { guardBurst } from '@/server/rate-limit';

/** Room for a note of 10,000 characters in any script. */
const MAX_LIBRARY_BYTES = 64 * 1024;

/** Device-authenticated library retrieval, and notes in the vault, for Eavesy's Mac assistant. */
export const Route = createFileRoute('/api/assistant/library')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'Sign in to search your recordings.' }, { status: 401 });
        }
        const limited = await guardBurst(actor.userId, 'assistant-library');
        if (limited) return limited;

        const input = await readJson(request, assistantLibraryRequestSchema, MAX_LIBRARY_BYTES);
        if (input instanceof Response) return input;

        const { env } = getCloudflareContext();
        try {
          const result = await runLibraryAction(getDb(), env, actor.userId, input);
          return Response.json(result, { headers: { 'cache-control': 'no-store' } });
        } catch (error) {
          if (error instanceof LibraryInputError) {
            return Response.json({ error: error.message }, { status: 400 });
          }
          if (error instanceof LibraryNotFoundError) {
            return Response.json({ error: error.message }, { status: 404 });
          }
          throw error;
        }
      },
    },
  },
});
