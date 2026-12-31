import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { bucket } from '@/server/r2';
import { deleteFile, fileResponse, readFile, VaultError } from '@/server/vault';

/** A file kept with a note: downloaded, never shown as a page of ours, or removed. */
export const Route = createFileRoute('/api/vault/files/$id')({
  server: {
    handlers: {
      GET: async ({ params }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        const found = await readFile(getDb(), actor.userId, params.id).catch((error: unknown) => {
          if (error instanceof VaultError) return null;
          throw error;
        });
        return (found && (await fileResponse(bucket(), found.file))) ?? Response.json({ error: 'not found' }, { status: 404 });
      },
      DELETE: async ({ params, request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        if (request.headers.get('origin') !== new URL(request.url).origin) return Response.json({ error: 'forbidden' }, { status: 403 });
        try {
          await deleteFile(getDb(), bucket(), actor.userId, params.id);
          return Response.json({ ok: true });
        } catch (error) {
          if (error instanceof VaultError) return Response.json({ error: 'not found' }, { status: error.status });
          throw error;
        }
      },
    },
  },
});
