import type Anthropic from '@anthropic-ai/sdk';

/**
 * What a provider sends with a tool call and wants back, unchanged, with the
 * tool's result: OpenAI's reasoning items, Gemini's thought signatures,
 * OpenRouter's `reasoning_details`. Without it the model loses its train of
 * thought between steps, and Gemini refuses the request.
 *
 * The Mac's thread keeps only words, calls and results, so this is kept on the
 * server, under the id of the reply's first tool call.
 */
export interface ReplyStateStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}

type Messages = Anthropic.MessageCreateParamsNonStreaming['messages'];

/** Where the current turn starts: just after the last message that is only the user's words. */
export function currentTurnStart(messages: Messages): number {
  const last = messages.findLastIndex((message) =>
    message.role === 'user' && (typeof message.content === 'string' || !message.content.some((part) => part.type === 'tool_result')));
  return last + 1;
}

function firstCallId(content: Messages[number]['content']): string | undefined {
  if (typeof content === 'string') return undefined;
  return content.find((part) => part.type === 'tool_use')?.id;
}

/** The kept state of the current turn's replies, by the message's place. Older turns don't need theirs. */
export async function loadReplyStates(store: ReplyStateStore | undefined, model: string, messages: Messages): Promise<Map<number, unknown>> {
  const states = new Map<number, unknown>();
  if (!store) return states;
  const start = currentTurnStart(messages);
  await Promise.all(messages.map(async (message, index) => {
    const id = index >= start && message.role === 'assistant' ? firstCallId(message.content) : undefined;
    if (!id) return;
    const state = await store.get(`${model}:${id}`);
    if (state) states.set(index, state);
  }));
  return states;
}

export async function saveReplyState(store: ReplyStateStore | undefined, model: string, content: Messages[number]['content'], state: unknown): Promise<void> {
  const id = firstCallId(content);
  if (store && id) await store.put(`${model}:${id}`, state);
}
