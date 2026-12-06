import { EMBEDDING_MODEL, type WorkersAiRunner } from './embed';

/**
 * Every Workers AI call in Eavesy goes through the Worker's own `AI` binding,
 * on the account the Worker is deployed to. This file is the one place that
 * names the models and the purposes they serve; docs/ARCHITECTURE.md ("AI
 * models") lists the quota that guards each purpose.
 *
 * Kept free of `@/` imports: the MCP Worker bundles it by relative path.
 */
export const WORKERS_AI_MODELS = {
  /** Speech to text, for every recording, import and dictation. */
  transcription: '@cf/openai/whisper-large-v3-turbo',
  /** Search and library vectors. Changing it means re-embedding the whole index. */
  embedding: EMBEDDING_MODEL,
  /**
   * Drafts answers across recordings, and translates. Workers AI retires models
   * (the previous one, qwen3-30b-a3b-fp8, on 2026-11-20, with HTTP 410): when
   * answers and translation both fail, check this id against the catalog first.
   */
  text: '@cf/qwen/qwen3.8-27b',
  /** Audits a drafted answer against its sources, and repairs transcript wording. */
  audit: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
} as const;

export const TRANSCRIPTION_MODEL = WORKERS_AI_MODELS.transcription;
export const LIBRARY_MODEL = WORKERS_AI_MODELS.text;
export const LIBRARY_AUDIT_MODEL = WORKERS_AI_MODELS.audit;
export const REPAIR_MODEL = WORKERS_AI_MODELS.audit;

/** Passed to the text model where speed matters more than deliberation (translation). */
export const NO_THINKING = { chat_template_kwargs: { enable_thinking: false } } as const;

/**
 * The text of a chat reply. Older Workers AI models put it in `response`
 * (a string, or an object when JSON was asked for); newer ones answer in the
 * OpenAI shape, `choices[0].message.content`.
 */
export function replyContent(result: unknown): unknown {
  if (!result || typeof result !== 'object') return undefined;
  const { response, choices } = result as { response?: unknown; choices?: { message?: { content?: unknown } }[] };
  if (response !== undefined && response !== null) return response;
  return Array.isArray(choices) ? choices[0]?.message?.content ?? undefined : undefined;
}

/** What a call is for. It only labels the log line for a failed call. */
export const AI_PURPOSES = [
  'transcription',
  'transcript-repair',
  'library-embedding',
  'search-embedding',
  'library-answer',
  'translation',
] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];

export interface WorkersAiEnv {
  AI?: WorkersAiRunner;
}

/**
 * The `AI` binding, labelled with what the call is for. A failed call logs the
 * purpose, model and time taken, never the input or the provider's reply: both
 * can hold what a user said.
 */
export function aiRunner(env: WorkersAiEnv, purpose: AiPurpose): WorkersAiRunner {
  const ai = env.AI;
  if (!ai) throw new Error('AI binding unavailable');
  return {
    async run(model, input) {
      const started = Date.now();
      try {
        return await ai.run(model, input);
      } catch (error) {
        console.warn(JSON.stringify({
          message: 'workers ai call failed',
          purpose,
          model,
          ms: Date.now() - started,
          error: error instanceof Error ? error.name : 'unknown',
        }));
        throw error;
      }
    },
  };
}
