import type Anthropic from '@anthropic-ai/sdk';
import { isRecord } from '@/lib/json';
import type { AssistantClient } from '@/server/assistant';
import { parseToolArgs, providerError, safeDetail, systemText } from './provider-wire';
import { loadReplyStates, saveReplyState, type ReplyStateStore } from './reply-state';

type InputItem = Record<string, unknown>;
type Part = Exclude<Anthropic.MessageParam['content'], string>[number];

function imagePart(source: Anthropic.ImageBlockParam['source']): InputItem[] {
  if (source.type === 'base64') return [{ type: 'input_image', image_url: `data:${source.media_type};base64,${source.data}` }];
  if (source.type === 'url') return [{ type: 'input_image', image_url: source.url }];
  return [];
}

function toolOutput(block: Extract<Part, { type: 'tool_result' }>): string | InputItem[] {
  const failed = block.is_error ? 'Tool failed.' : '';
  if (typeof block.content === 'string') return block.content || failed;
  const parts = (block.content ?? []).flatMap((part): InputItem[] => {
    if (part.type === 'text') return [{ type: 'input_text', text: part.text }];
    return part.type === 'image' ? imagePart(part.source) : [];
  });
  return parts.length ? parts : failed;
}

function userItems(content: Anthropic.MessageParam['content']): InputItem[] {
  if (typeof content === 'string') return [{ role: 'user', content }];
  const results: InputItem[] = [];
  const parts: InputItem[] = [];
  for (const block of content) {
    if (block.type === 'tool_result') results.push({ type: 'function_call_output', call_id: block.tool_use_id, output: toolOutput(block) });
    else if (block.type === 'text' && block.text) parts.push({ type: 'input_text', text: block.text });
    else if (block.type === 'image') parts.push(...imagePart(block.source));
  }
  return parts.length ? [...results, { role: 'user', content: parts }] : results;
}

function assistantItems(content: Anthropic.MessageParam['content'], kept: unknown): InputItem[] {
  if (typeof content === 'string') return [{ role: 'assistant', content }];
  const calls = content.flatMap((block): InputItem[] => block.type === 'tool_use'
    ? [{ type: 'function_call', call_id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) }]
    : []);
  // OpenAI's own items in the order it sent them, since each piece of reasoning
  // must be followed by what it led to. Not if the thread dropped one of the
  // calls: a call without a result, or reasoning without its call, is refused.
  if (Array.isArray(kept)) {
    const items = kept.filter(isRecord);
    const keptCalls = items.filter((item) => item.type === 'function_call');
    if (keptCalls.length === calls.length && keptCalls.every((item) => calls.some((call) => call.call_id === item.call_id))) return items;
  }
  const text = content.flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join('\n');
  return [...(text ? [{ role: 'assistant', content: text }] : []), ...calls];
}

/**
 * OpenAI's models through its Responses API. Chat Completions refuses tools on
 * the GPT-6 models unless their reasoning is off.
 * https://developers.openai.com/api/docs/guides/reasoning
 */
export function createOpenAiAssistantClient(opts: {
  apiKey: string;
  url: string;
  headers?: Record<string, string>;
  replyStates?: ReplyStateStore;
  fetchImpl?: typeof fetch;
}): AssistantClient {
  const fetcher = opts.fetchImpl ?? fetch;
  return {
    messages: {
      create: async (params, reqOpts) => {
        const states = await loadReplyStates(opts.replyStates, params.model, params.messages);
        const tools = (params.tools ?? [])
          .filter((tool): tool is Anthropic.Tool => 'input_schema' in tool)
          .map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.input_schema, strict: false }));
        const effort = params.output_config?.effort;
        const instructions = systemText(params.system);
        const res = await fetcher(opts.url, {
          method: 'POST',
          headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json', ...opts.headers },
          body: JSON.stringify({
            model: params.model,
            // OpenAI keeps no copy of the conversation; reasoning comes back encrypted instead.
            store: false,
            include: ['reasoning.encrypted_content'],
            ...(instructions ? { instructions } : {}),
            input: params.messages.flatMap((message, index) => message.role === 'assistant'
              ? assistantItems(message.content, states.get(index))
              : userItems(message.content)),
            max_output_tokens: params.max_tokens,
            ...(tools.length ? { tools } : {}),
            ...(effort ? { reasoning: { effort } } : {}),
          }),
          signal: reqOpts?.signal,
        });
        if (!res.ok) throw await providerError('openai', res, opts.apiKey);

        const json: unknown = await res.json();
        const reply = isRecord(json) ? json : {};
        if (reply.status === 'failed') {
          const message = isRecord(reply.error) && typeof reply.error.message === 'string' ? reply.error.message : '';
          throw new Error(`openai reply failed${safeDetail(message, opts.apiKey)}`);
        }
        const cut = reply.status === 'incomplete';
        const reason = isRecord(reply.incomplete_details) ? reply.incomplete_details.reason : undefined;
        // Stopped for something other than length, such as OpenAI's content filter: half of it is no answer.
        if (cut && typeof reason === 'string' && reason !== 'max_output_tokens') throw new Error(`openai reply stopped early${safeDetail(reason, opts.apiKey)}`);
        const output = Array.isArray(reply.output) ? reply.output.filter(isRecord) : [];
        const content: Anthropic.ContentBlock[] = [];
        for (const item of output) {
          if (item.type === 'message' && Array.isArray(item.content)) {
            const text = item.content.filter(isRecord)
              .map((part) => (typeof part.text === 'string' ? part.text : typeof part.refusal === 'string' ? part.refusal : ''))
              .join('');
            if (text) content.push({ type: 'text', text, citations: [] });
          } else if (item.type === 'function_call' && typeof item.name === 'string' && item.name && typeof item.call_id === 'string') {
            content.push({ type: 'tool_use', id: item.call_id, name: item.name, input: parseToolArgs(item.arguments) } as unknown as Anthropic.ContentBlock);
          }
        }
        const called = content.some((block) => block.type === 'tool_use');
        if (called && !cut) {
          await saveReplyState(opts.replyStates, params.model, content, output);
        }

        const usage = isRecord(reply.usage) ? reply.usage : {};
        return {
          id: typeof reply.id === 'string' ? reply.id : `msg_${crypto.randomUUID()}`,
          type: 'message',
          role: 'assistant',
          model: params.model,
          content,
          // A cut-off reply can end in half a tool call, so that comes first.
          stop_reason: cut ? 'max_tokens' : called ? 'tool_use' : 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
            output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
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
