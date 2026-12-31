import type Anthropic from '@anthropic-ai/sdk';
import {
  type AiProvider,
  type AssistantEffort,
  assistantModelInfo,
  chosenAssistantModel,
  chosenEffort,
  rawProviderModel,
} from '@/lib/ai/model-choice';
import { anthropic, anthropicForUser } from '@/lib/ai/client';
import { readServerEnv } from '@/lib/env';
import { isRecord } from '@/lib/json';
import type { AssistantClient } from '@/server/assistant';
import { createOpenAiAssistantClient } from './openai-responses';
import { parseToolArgs, providerError, systemText } from './provider-wire';
import { currentTurnStart, loadReplyStates, saveReplyState, type ReplyStateStore } from './reply-state';

export interface ProviderEnv {
  CF_AI_GATEWAY_BASE_URL?: string;
  CF_AIG_TOKEN?: string;
}

export interface AssistantKeyRing {
  byoAnthropicKey?: string | null;
  byoOpenAiKey?: string | null;
  byoGeminiKey?: string | null;
  byoOpenRouterKey?: string | null;
  assistantModel?: string | null;
  assistantEffort?: string | null;
}

export interface AssistantRuntime {
  client: AssistantClient;
  /** Full model id (including provider prefix when non-Anthropic). */
  modelId: string;
  /** Raw provider model identifier passed inside API requests. */
  model: string;
  provider: AiProvider;
  billedTo: 'platform' | 'user';
  effort: AssistantEffort;
}

type UserContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface ChatMessageOut {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | UserContentPart[] | null;
  tool_call_id?: string;
  tool_calls?: {
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
    /** Gemini's thought signature, sent back with the call it came with. */
    extra_content?: unknown;
  }[];
  /** OpenRouter's reasoning, sent back with the calls it led to. */
  reasoning_details?: unknown[];
}

/** What a Chat Completions reply with tool calls needs sent back (`reply-state.ts`). */
interface ChatReplyState {
  extraContent: Record<string, unknown>;
  reasoningDetails?: unknown[];
}

function chatReplyState(value: unknown): ChatReplyState | undefined {
  if (!isRecord(value) || !isRecord(value.extraContent)) return undefined;
  return { extraContent: value.extraContent, ...(Array.isArray(value.reasoningDetails) ? { reasoningDetails: value.reasoningDetails } : {}) };
}

/**
 * Google's stand-in for a signature that was lost: without one, Gemini refuses
 * a call made in the current turn. A last resort, since it reasons worse.
 * https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking/thought-signatures
 */
const LOST_SIGNATURE = { google: { thought_signature: 'skip_thought_signature_validator' } };

function gatewayBase(env?: ProviderEnv): string | undefined {
  const raw = env?.CF_AI_GATEWAY_BASE_URL ?? readServerEnv('CF_AI_GATEWAY_BASE_URL');
  const trimmed = raw?.trim().replace(/\/+$/, '');
  return trimmed || undefined;
}

function gatewayAuthHeader(env?: ProviderEnv): Record<string, string> {
  const token = (env?.CF_AIG_TOKEN ?? readServerEnv('CF_AIG_TOKEN'))?.trim();
  return token ? { 'cf-aig-authorization': `Bearer ${token}` } : {};
}

export function providerEndpoint(provider: Exclude<AiProvider, 'anthropic'>, env?: ProviderEnv): string {
  const gw = gatewayBase(env);
  if (gw) {
    switch (provider) {
      case 'openai':
        return `${gw}/openai/responses`;
      case 'gemini':
        return `${gw}/google-ai-studio/v1beta/openai/chat/completions`;
      case 'openrouter':
        return `${gw}/openrouter/v1/chat/completions`;
    }
  }
  switch (provider) {
    case 'openai':
      return 'https://api.openai.com/v1/responses';
    case 'gemini':
      return 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
    case 'openrouter':
      return 'https://openrouter.ai/api/v1/chat/completions';
  }
}

function toChatMessages(
  params: Anthropic.MessageCreateParamsNonStreaming,
  provider: ChatProvider,
  states: ReadonlyMap<number, unknown>,
): ChatMessageOut[] {
  const turnStart = currentTurnStart(params.messages);
  const out: ChatMessageOut[] = [];
  const sys = systemText(params.system);
  if (sys) {
    out.push({ role: 'system', content: sys });
  }

  for (const [index, msg] of params.messages.entries()) {
    if (typeof msg.content === 'string') {
      out.push({ role: msg.role, content: msg.content });
      continue;
    }

    if (msg.role === 'user') {
      const parts: UserContentPart[] = [];
      let hasImage = false;
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          const resultText =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content.flatMap((c) => ('text' in c && typeof c.text === 'string' ? [c.text] : [])).join('\n')
                : '';
          out.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: resultText || (block.is_error ? 'Tool failed.' : ''),
          });
          // A tool's answer is words only here, so its picture follows as the user's.
          for (const part of Array.isArray(block.content) ? block.content : []) {
            if (part.type !== 'image' || part.source.type !== 'base64') continue;
            hasImage = true;
            parts.push({ type: 'image_url', image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` } });
          }
        } else if (block.type === 'text' && block.text) {
          parts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image') {
          if (block.source.type === 'base64') {
            hasImage = true;
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
            });
          } else if (block.source.type === 'url' && block.source.url) {
            hasImage = true;
            parts.push({ type: 'image_url', image_url: { url: block.source.url } });
          }
        }
      }
      if (parts.length) {
        if (hasImage) {
          out.push({ role: 'user', content: parts });
        } else {
          out.push({
            role: 'user',
            content: parts
              .filter((p): p is Extract<UserContentPart, { type: 'text' }> => p.type === 'text')
              .map((p) => p.text)
              .join('\n\n'),
          });
        }
      }
      continue;
    }

    // Assistant message: collect text and tool_use blocks.
    const textParts: string[] = [];
    const toolCalls: NonNullable<ChatMessageOut['tool_calls']> = [];
    const state = chatReplyState(states.get(index));
    for (const block of msg.content) {
      if (block.type === 'text' && block.text) {
        textParts.push(block.text);
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
          ...(state?.extraContent[block.id] ? { extra_content: state.extraContent[block.id] } : {}),
        });
      }
    }
    // Gemini signs only the first of several calls made together.
    if (provider === 'gemini' && index >= turnStart && toolCalls.length && !toolCalls.some((call) => call.extra_content)) {
      console.warn(JSON.stringify({ message: 'gemini thought signature missing' }));
      toolCalls[0].extra_content = LOST_SIGNATURE;
    }
    out.push({
      role: 'assistant',
      content: textParts.length ? textParts.join('\n') : toolCalls.length ? null : '',
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      ...(toolCalls.length && state?.reasoningDetails ? { reasoning_details: state.reasoningDetails } : {}),
    });
  }

  return out;
}

function toChatTools(tools: Anthropic.MessageCreateParamsNonStreaming['tools']) {
  if (!tools?.length) return undefined;
  return tools
    .filter((tool): tool is Anthropic.Tool => 'input_schema' in tool)
    .map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.input_schema,
      },
    }));
}

/** Providers spoken to in the Chat Completions format. OpenAI itself is not one: see `openai-responses.ts`. */
type ChatProvider = 'gemini' | 'openrouter';

export function createOpenAiCompatAssistantClient(opts: {
  provider: ChatProvider;
  apiKey: string;
  baseUrl?: string;
  supportsThinking?: boolean;
  env?: ProviderEnv;
  replyStates?: ReplyStateStore;
  fetchImpl?: typeof fetch;
}): AssistantClient {
  const usingGateway = !opts.baseUrl && Boolean(gatewayBase(opts.env));
  const url = opts.baseUrl ?? providerEndpoint(opts.provider, opts.env);
  const fetcher = opts.fetchImpl ?? fetch;
  const extraHeaders: Record<string, string> = {
    ...(usingGateway ? gatewayAuthHeader(opts.env) : {}),
    ...(opts.provider === 'openrouter' ? { 'HTTP-Referer': 'https://eavesy.com', 'X-Title': 'Eavesy' } : {}),
  };

  return {
    messages: {
      create: async (params, reqOpts) => {
        const effort = params.output_config?.effort;
        const states = await loadReplyStates(opts.replyStates, params.model, params.messages);
        const body: Record<string, unknown> = {
          model: params.model,
          messages: toChatMessages(params, opts.provider, states),
          max_tokens: params.max_tokens,
        };
        const tools = toChatTools(params.tools);
        if (tools) body.tools = tools;
        if (effort && opts.supportsThinking) {
          if (opts.provider === 'openrouter') {
            body.reasoning = { effort };
          } else {
            body.reasoning_effort = effort;
          }
        }

        const res = await fetcher(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${opts.apiKey}`,
            'content-type': 'application/json',
            ...extraHeaders,
          },
          body: JSON.stringify(body),
          signal: reqOpts?.signal,
        });

        if (!res.ok) throw await providerError(opts.provider, res, opts.apiKey);

        const json: unknown = await res.json();
        const choices = isRecord(json) && Array.isArray(json.choices) ? json.choices : [];
        const first = isRecord(choices[0]) ? choices[0] : undefined;
        const message = first && isRecord(first.message) ? first.message : undefined;
        const finishReason = first && typeof first.finish_reason === 'string' ? first.finish_reason : null;

        const content: Anthropic.ContentBlock[] = [];
        const rawText =
          message && typeof message.content === 'string'
            ? message.content
            : message && Array.isArray(message.content)
              ? message.content.map((p) => (isRecord(p) && typeof p.text === 'string' ? p.text : '')).join('')
              : '';
        if (rawText) {
          content.push({ type: 'text', text: rawText, citations: [] });
        }

        let pushedToolCalls = 0;
        const extraContent: Record<string, unknown> = {};
        const rawToolCalls = message && Array.isArray(message.tool_calls) ? message.tool_calls : [];
        for (const call of rawToolCalls) {
          if (!isRecord(call)) continue;
          const fn = isRecord(call.function) ? call.function : undefined;
          const name = fn && typeof fn.name === 'string' ? fn.name : '';
          if (!name) continue;
          const id = typeof call.id === 'string' && call.id ? call.id : `call_${crypto.randomUUID()}`;
          pushedToolCalls += 1;
          if (call.extra_content) extraContent[id] = call.extra_content;
          content.push({
            type: 'tool_use',
            id,
            name,
            input: parseToolArgs(fn?.arguments),
          } as unknown as Anthropic.ContentBlock);
        }

        // A cut-off reply can end in half a tool call, so that comes first.
        const stopReason: Anthropic.Message['stop_reason'] = finishReason === 'length'
          ? 'max_tokens'
          : pushedToolCalls > 0
            ? 'tool_use'
            : 'end_turn';
        const reasoningDetails = message && Array.isArray(message.reasoning_details) ? message.reasoning_details : undefined;
        if (stopReason === 'tool_use' && (reasoningDetails || Object.keys(extraContent).length)) {
          await saveReplyState(opts.replyStates, params.model, content, {
            extraContent,
            ...(reasoningDetails ? { reasoningDetails } : {}),
          } satisfies ChatReplyState);
        }

        const usageObj = isRecord(json) && isRecord(json.usage) ? json.usage : undefined;
        const inputTokens = usageObj && typeof usageObj.prompt_tokens === 'number' ? usageObj.prompt_tokens : 0;
        const outputTokens = usageObj && typeof usageObj.completion_tokens === 'number' ? usageObj.completion_tokens : 0;

        return {
          id: isRecord(json) && typeof json.id === 'string' ? json.id : `msg_${crypto.randomUUID()}`,
          type: 'message',
          role: 'assistant',
          model: params.model,
          content,
          stop_reason: stopReason,
          stop_sequence: null,
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            cache_creation: null,
            server_tool_use: null,
            service_tier: null,
          },
        } as unknown as Anthropic.Message;
      },
    },
  };
}

export function resolveAssistantRuntime(
  user?: AssistantKeyRing | null,
  overrides?: { model?: string | null; effort?: string | null },
  env?: ProviderEnv,
  replyStates?: ReplyStateStore,
): AssistantRuntime {
  const anthropicKey = user?.byoAnthropicKey?.trim() || undefined;
  const openAiKey = user?.byoOpenAiKey?.trim() || undefined;
  const geminiKey = user?.byoGeminiKey?.trim() || undefined;
  const openRouterKey = user?.byoOpenRouterKey?.trim() || undefined;

  const connected = {
    anthropic: Boolean(anthropicKey),
    openai: Boolean(openAiKey),
    gemini: Boolean(geminiKey),
    openrouter: Boolean(openRouterKey),
  };

  const requested = overrides?.model ?? user?.assistantModel;
  const modelId = chosenAssistantModel(requested, connected);
  const info = assistantModelInfo(modelId);
  const effort = chosenEffort(overrides?.effort ?? user?.assistantEffort);
  const rawModel = rawProviderModel(modelId);

  if (info.provider === 'openai' && openAiKey) {
    return {
      client: createOpenAiAssistantClient({
        apiKey: openAiKey,
        url: providerEndpoint('openai', env),
        headers: gatewayBase(env) ? gatewayAuthHeader(env) : {},
        replyStates,
      }),
      modelId,
      model: rawModel,
      provider: 'openai',
      billedTo: 'user',
      effort,
    };
  }
  if (info.provider === 'gemini' && geminiKey) {
    return {
      client: createOpenAiCompatAssistantClient({ provider: 'gemini', apiKey: geminiKey, supportsThinking: info.supportsThinking, env, replyStates }),
      modelId,
      model: rawModel,
      provider: 'gemini',
      billedTo: 'user',
      effort,
    };
  }
  if (info.provider === 'openrouter' && openRouterKey) {
    return {
      client: createOpenAiCompatAssistantClient({ provider: 'openrouter', apiKey: openRouterKey, supportsThinking: info.supportsThinking, env, replyStates }),
      modelId,
      model: rawModel,
      provider: 'openrouter',
      billedTo: 'user',
      effort,
    };
  }

  return {
    client: anthropicKey ? anthropicForUser(anthropicKey, env) : anthropic(),
    modelId,
    model: rawModel,
    provider: 'anthropic',
    billedTo: anthropicKey ? 'user' : 'platform',
    effort,
  };
}
