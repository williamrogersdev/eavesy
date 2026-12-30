import { eq } from 'drizzle-orm';
import { getDb } from '@/db/client';
import { users } from '@/db/schema';
import { chosenModel, DEFAULT_ASSISTANT_MODEL, type AssistantEffort } from '@/lib/ai/model-choice';
import { type AssistantRuntime, type ProviderEnv, resolveAssistantRuntime } from '@/lib/providers/assistant-providers';
import { replyStateStore } from '@/server/reply-state';
import { openUserKeys } from '@/server/secret-box';

/** The model the account chose for Eavesy's assistant, or the default. */
export async function assistantModelFor(userId: string): Promise<string> {
  const row = (await getDb().select({ assistantModel: users.assistantModel }).from(users).where(eq(users.id, userId)).limit(1))[0];
  return chosenModel(row?.assistantModel, DEFAULT_ASSISTANT_MODEL);
}

/** Resolves the account's active provider client, model, BYOK key, and reasoning effort. */
export async function assistantRuntimeFor(
  userId: string,
  overrides?: { model?: string; effort?: AssistantEffort },
  env?: ProviderEnv,
): Promise<AssistantRuntime> {
  const row = (
    await getDb()
      .select({
        assistantModel: users.assistantModel,
        assistantEffort: users.assistantEffort,
        byoAnthropicKey: users.byoAnthropicKey,
        byoOpenAiKey: users.byoOpenAiKey,
        byoGeminiKey: users.byoGeminiKey,
        byoOpenRouterKey: users.byoOpenRouterKey,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
  )[0];
  const unlocked = row ? await openUserKeys(row) : undefined;
  return resolveAssistantRuntime(unlocked, overrides, env, replyStateStore(userId));
}
