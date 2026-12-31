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
  /** Who spoke when on a one-track recording (speaker labels only; the words stay Whisper's). */
  speakers: '@cf/deepgram/nova-3',
  /** Search and library vectors. Changing it means re-embedding the whole index. */
  embedding: EMBEDDING_MODEL,
  /**
   * Drafts answers across recordings, and translates. Workers AI retires models:
   * when answers and translation both fail, check this id against the catalog
   * (docs/ARCHITECTURE.md, "AI models").
   */
  text: '@cf/qwen/qwen3.8-27b',
  /** Audits a drafted answer against its sources. Needs the Workers Paid plan. */
  audit: '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  /** Audits instead when that one refuses: Cloudflare allows it 20 calls a minute per account. */
  auditBackup: '@cf/google/gemma-4-26b-a4b-it',
  /** Repairs transcript wording. Runs on every piece of a recording, so it can't have that limit. */
  repair: '@cf/google/gemma-4-26b-a4b-it',
} as const;

export const TRANSCRIPTION_MODEL = WORKERS_AI_MODELS.transcription;
export const SPEAKER_MODEL = WORKERS_AI_MODELS.speakers;
export const LIBRARY_MODEL = WORKERS_AI_MODELS.text;
export const LIBRARY_AUDIT_MODEL = WORKERS_AI_MODELS.audit;
export const LIBRARY_AUDIT_BACKUP_MODEL = WORKERS_AI_MODELS.auditBackup;
export const REPAIR_MODEL = WORKERS_AI_MODELS.repair;

/**
 * Turns off a model's reasoning: with it on, answers and translation are too
 * slow to wait for (docs/ARCHITECTURE.md, "AI models").
 */
export const NO_THINKING = { chat_template_kwargs: { enable_thinking: false } } as const;
/** The same for DeepSeek, which has its own switch. */
export const NO_REASONING = { reasoning_effort: 'none' } as const;

/**
 * The text of a chat reply. Older Workers AI models put it in `response`
 * (a string, or an object when JSON was asked for); newer ones answer in the
 * OpenAI shape, `choices[0].message.content`. `response` wins unless it is
 * empty. A leading `<think>` block, which some reasoning models leave in the
 * content, is dropped.
 */
export function replyContent(result: unknown): unknown {
  if (!result || typeof result !== 'object') return undefined;
  const { response, choices } = result as { response?: unknown; choices?: { message?: { content?: unknown } }[] };
  for (const value of [response, Array.isArray(choices) ? choices[0]?.message?.content : undefined]) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return value;
    const text = value.replace(/^\s*<think>[\s\S]*?<\/think>/, '').trim();
    if (text) return text;
  }
  return undefined;
}

/** True when the model stopped because it ran out of tokens, so the reply is cut off. */
export function replyCutShort(result: unknown): boolean {
  const reason = (result as { choices?: { finish_reason?: unknown }[] } | null)?.choices?.[0]?.finish_reason;
  return typeof reason === 'string' && reason !== 'stop';
}

/** What a call is for. It only labels the log line for a failed call. */
export const AI_PURPOSES = [
  'transcription',
  'speaker-labels',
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
