import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import { teamReadableAudio } from '@/db/repo/team-access';
import { resolveActor } from '@/server/auth';
import { audioResponse } from '@/server/audio-response';

export const Route = createFileRoute('/api/audio/$')({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const path = params._splat ?? '';
        if (!path) return Response.json({ error: 'bad key' }, { status: 400 });

        let actor;
        try {
          actor = await resolveActor();
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }

        const [scope, ownerId] = path.split('/');
        if ((scope !== 'users' && scope !== 'anonymous') || !ownerId) {
          return Response.json({ error: 'invalid audio path' }, { status: 400 });
        }
        // Your own audio, or a teammate's recording you can read as the team's owner or admin.
        if (ownerId !== actor.userId && !(await teamReadableAudio(getDb(), { viewerId: actor.userId, key: path }))) {
          return Response.json({ error: 'forbidden' }, { status: 403 });
        }

        return audioResponse(request, path, { cacheControl: 'private, max-age=3600' });
      },
    },
  },
});
