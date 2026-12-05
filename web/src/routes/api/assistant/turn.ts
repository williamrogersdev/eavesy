import { createFileRoute } from '@tanstack/react-router';
import { getDb } from '@/db/client';
import { MAX_TURN_BYTES, readJson, respond, runTurnWithLibrary, turnInput } from '@/server/assistant';
import { executeLibraryToolCall } from '@/server/assistant-library';
import { assistantRuntimeFor } from '@/server/assistant-model';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { resolveIngestActor } from '@/server/device-auth';
import { guardSpend, guardUserQuota, refundSpend, refundUserQuota } from '@/server/rate-limit';

/** One step of Eavesy's conversation for the Mac app: text and tool calls back. */
export const Route = createFileRoute('/api/assistant/turn')({ server: { handlers: {
  POST: async ({ request }) => {
    let actor;
    try { actor = await resolveIngestActor(request); }
    catch { return Response.json({ error: 'Sign in to talk to Eavesy.' }, { status: 401 }); }
    const input = await readJson(request, turnInput, MAX_TURN_BYTES);
    if (input instanceof Response) return input;
    const chargedAt = Date.now();
    const quota = await guardUserQuota(actor.userId, 'assistant', chargedAt);
    if (quota) return quota;
    const limited = await guardSpend(request, 'assistant', { perMin: 60, perDay: 20_000 });
    if (limited) { await refundUserQuota(actor.userId, 'assistant', chargedAt); return limited; }
    const { env } = getCloudflareContext();
    const extraCharges: number[] = [];
    return respond(async () => {
      const runtime = await assistantRuntimeFor(
        actor.userId,
        { model: input.model, effort: input.effort },
        env,
      );
      return runTurnWithLibrary(runtime.client, input, {
        model: runtime.model,
        effort: runtime.effort,
        nowMs: chargedAt,
        admitExtraStep: async () => {
          const stepAt = Date.now();
          if (await guardUserQuota(actor.userId, 'assistant', stepAt)) return false;
          if (await guardSpend(request, 'assistant', { perMin: 60, perDay: 20_000 })) {
            await refundUserQuota(actor.userId, 'assistant', stepAt);
            return false;
          }
          extraCharges.push(stepAt);
          return true;
        },
        executeLibraryTool: (name, toolInput) =>
          executeLibraryToolCall(getDb(), env, actor.userId, name, toolInput),
      });
    }, async () => {
      const allCharges = [chargedAt, ...extraCharges];
      await Promise.allSettled(
        allCharges.flatMap((ts) => [refundUserQuota(actor.userId, 'assistant', ts), refundSpend('assistant', ts)]),
      );
    });
  },
} } });
