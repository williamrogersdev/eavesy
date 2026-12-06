import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import * as meetingsRepo from '@/db/repo/meetings';
import { audioResponse } from '@/server/audio-response';
import { resolveIngestActor } from '@/server/device-auth';

const AUDIO_TYPE = { m4a: 'audio/mp4', webm: 'audio/webm', opus: 'audio/ogg', wav: 'audio/wav', mp3: 'audio/mpeg' } as const;

// A recording's audio for a paired device's player: the owner's own, not
// deleted, with Range support so the phone streams and seeks instead of
// downloading the whole file.
export const Route = createFileRoute('/api/devices/sessions/$id/audio')({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        let actor;
        try {
          actor = await resolveIngestActor(request);
        } catch {
          return Response.json({ error: 'unauthenticated' }, { status: 401 });
        }
        const meeting = await meetingsRepo.get(getDb(), { meetingId: params.id, userId: actor.userId });
        if (!meeting?.audioR2Key) return Response.json({ error: 'not_found' }, { status: 404 });
        return audioResponse(request, meeting.audioR2Key, {
          cacheControl: 'private, max-age=3600',
          fallbackType: meeting.audioFormat ? AUDIO_TYPE[meeting.audioFormat] : null,
        });
      },
    },
  },
});
