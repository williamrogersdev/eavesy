import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { rateLimit } from '@/server/rate-limit';
import { bucket } from '@/server/r2';
import { earlierVersion, FILE_MAX_BYTES, filesOf, linksOf, newFile, readNote, storeFile, VaultError, vaultLog } from '@/server/vault';
import { AgentTaskError } from '@/server/agent-tasks';

const failed = (error: unknown) => {
  if (error instanceof VaultError || error instanceof AgentTaskError) return Response.json({ error: error.message }, { status: error.status });
  throw error;
};

/** What is kept with a note and around it: files, links and history. With `version`, an earlier text. POST adds a file, sent as it is. */
export const Route = createFileRoute('/api/vault/notes/$id')({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        const db = getDb();
        const headers = { 'cache-control': 'private, no-store' };
        const version = Number(new URL(request.url).searchParams.get('version') ?? 0);
        try {
          if (Number.isSafeInteger(version) && version > 0) return Response.json(await earlierVersion(db, bucket(), actor.userId, params.id, version), { headers });
          const note = await readNote(db, actor.userId, params.id);
          const [files, links, log] = await Promise.all([filesOf(db, actor.userId, note.id), linksOf(db, actor.userId, note), vaultLog(db, actor.userId, { noteId: note.id, limit: 50 })]);
          return Response.json({ files, ...links, history: log.entries }, { headers });
        } catch (error) {
          return failed(error);
        }
      },
      POST: async ({ params, request }) => {
        const actor = await resolveActor().catch(() => null);
        if (!actor) return Response.json({ error: 'unauthenticated' }, { status: 401 });
        const url = new URL(request.url);
        if (request.headers.get('origin') !== url.origin) return Response.json({ error: 'forbidden' }, { status: 403 });
        // A browser always sends a file's length, so one that is too large is refused before it is read.
        const length = Number(request.headers.get('content-length') ?? Number.NaN);
        if (!(length > 0)) return Response.json({ error: 'The file is empty.' }, { status: 400 });
        if (length > FILE_MAX_BYTES) return Response.json({ error: `The file is too large: the limit is ${FILE_MAX_BYTES / 1024 / 1024} MB.` }, { status: 413 });
        const limited = await rateLimit({ key: `web-file:${actor.userId}`, limit: 200, windowSec: 3600, failMode: 'closed' });
        if (!limited.allowed) return Response.json({ error: 'You have added many files in the last hour. Try again later.' }, { status: 429 });
        const db = getDb();
        try {
          const body = new Uint8Array(await request.arrayBuffer());
          const file = await newFile(db, actor.userId, { userId: actor.userId, agent: null, connection: null }, { noteId: params.id, name: url.searchParams.get('name') });
          return Response.json(await storeFile(db, bucket(), file, body), { status: 201 });
        } catch (error) {
          return failed(error);
        }
      },
    },
  },
});
