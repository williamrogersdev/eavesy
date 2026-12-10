import { guardUserQuota, refundUserQuota } from '@/server/rate-limit';
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { getDb } from '@/db/client';
import { resolveActor } from '@/server/auth';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { aiRunner } from '@/lib/ai/workers-ai';
import { LibraryVerificationError } from '@/lib/ai/library-answer';
import { askLibrary } from '@/server/library-memory';
import type { ProcessingEnv } from '@/server/processing-worker';
const input = z.object({ question: z.string().trim().min(3).max(1000) });
export const Route = createFileRoute('/api/library/ask')({ server: { handlers: {
  POST: async ({ request }) => {
    let actor;
    try { actor = await resolveActor(); } catch { return Response.json({ error: 'unauthenticated' }, { status: 401 }); }
    const parsed = input.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: 'Enter a question between 3 and 1000 characters.' }, { status: 400 });
    // Answers share the daily chat quota (QUOTA_CHAT_PER_DAY) with the assistant and MCP ask_library.
    const chargedAt = Date.now();
    const limited = await guardUserQuota(actor.userId, 'chat', chargedAt);
    if (limited) return limited;
    const env = getCloudflareContext<ProcessingEnv>().env;
    try { return Response.json(await askLibrary(getDb(), actor.userId, parsed.data.question, { ai: aiRunner(env, 'library-answer'), embedAi: aiRunner(env, 'search-embedding'), vectorize: env.VECTORIZE })); }
    catch (error) {
      // An answer that was never written doesn't count against the day.
      await refundUserQuota(actor.userId, 'chat', chargedAt);
      if (error instanceof LibraryVerificationError) return Response.json({ error: error.message, retryable: true }, { status: 503 });
      return Response.json({ error: 'Could not write an answer just now. Your recordings are still searchable; please retry in a minute.', retryable: true }, { status: 503 });
    }
  },
} } });
