import { describe, expect, test } from 'bun:test';
import {
  createOpenAiCompatAssistantClient,
  providerEndpoint,
  resolveAssistantRuntime,
} from './assistant-providers';

describe('providerEndpoint', () => {
  test('uses direct provider endpoints when Cloudflare AI Gateway is unconfigured', () => {
    expect(providerEndpoint('openai', {})).toBe('https://api.openai.com/v1/chat/completions');
    expect(providerEndpoint('gemini', {})).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(providerEndpoint('openrouter', {})).toBe('https://openrouter.ai/api/v1/chat/completions');
  });

  test('routes through Cloudflare AI Gateway when CF_AI_GATEWAY_BASE_URL is configured', () => {
    const env = { CF_AI_GATEWAY_BASE_URL: 'https://gateway.ai.cloudflare.com/v1/acct/eavesy/' };
    expect(providerEndpoint('openai', env)).toBe('https://gateway.ai.cloudflare.com/v1/acct/eavesy/openai/chat/completions');
    expect(providerEndpoint('gemini', env)).toBe('https://gateway.ai.cloudflare.com/v1/acct/eavesy/google-ai-studio/v1beta/openai/chat/completions');
    expect(providerEndpoint('openrouter', env)).toBe('https://gateway.ai.cloudflare.com/v1/acct/eavesy/openrouter/v1/chat/completions');
  });
});

describe('createOpenAiCompatAssistantClient', () => {
  test('converts Anthropic messages/tools to OpenAI format and parses tool_use replies', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};

    const client = createOpenAiCompatAssistantClient({
      provider: 'openai',
      apiKey: 'sk-test-openai',
      env: {
        CF_AI_GATEWAY_BASE_URL: 'https://gateway.ai.cloudflare.com/v1/acct/eavesy',
        CF_AIG_TOKEN: 'cf-secret',
      },
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-1',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: 'Checking your recordings.',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'list_recordings', arguments: '{"limit":5}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const msg = await client.messages.create({
      model: 'gpt-5.4',
      max_tokens: 4000,
      system: 'You are Eavesy.',
      output_config: { effort: 'high' } as never,
      tools: [
        {
          name: 'list_recordings',
          description: 'List recordings',
          input_schema: { type: 'object', properties: { limit: { type: 'integer' } } },
        },
      ],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'summarize yesterday' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'prev_1', name: 'list_action_items', input: {} }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'prev_1', content: '0 items' }],
        },
      ],
    });

    expect(seenUrl).toBe('https://gateway.ai.cloudflare.com/v1/acct/eavesy/openai/chat/completions');
    expect(seenHeaders.authorization).toBe('Bearer sk-test-openai');
    expect(seenHeaders['cf-aig-authorization']).toBe('Bearer cf-secret');
    expect(seenBody.model).toBe('gpt-5.4');
    expect(seenBody.max_completion_tokens).toBe(4000);
    expect(seenBody.reasoning_effort).toBe('high');
    expect((seenBody.messages as { role: string }[]).map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(msg.stop_reason).toBe('tool_use');
    expect(msg.content).toEqual([
      { type: 'text', text: 'Checking your recordings.', citations: [] },
      { type: 'tool_use', id: 'call_1', name: 'list_recordings', input: { limit: 5 } },
    ] as never);
  });

  test('sends reasoning_effort for thinking-enabled Gemini and omits it for non-thinking OpenRouter models', async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ id: 'c1', choices: [{ finish_reason: 'stop', message: { content: 'Done.' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const gemini = createOpenAiCompatAssistantClient({
      provider: 'gemini',
      apiKey: 'AIza-test',
      supportsThinking: true,
      fetchImpl: mockFetch,
    });
    await gemini.messages.create({
      model: 'gemini-2.5-pro',
      max_tokens: 4000,
      output_config: { effort: 'high' } as never,
      messages: [{ role: 'user', content: 'hi' }],
    });

    const openrouterPlain = createOpenAiCompatAssistantClient({
      provider: 'openrouter',
      apiKey: 'sk-or-test',
      supportsThinking: false,
      fetchImpl: mockFetch,
    });
    await openrouterPlain.messages.create({
      model: 'google/gemini-2.5-pro',
      max_tokens: 4000,
      output_config: { effort: 'high' } as never,
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(sentBodies[0]?.reasoning_effort).toBe('high');
    expect('reasoning_effort' in (sentBodies[1] ?? {})).toBe(false);
  });
});

describe('resolveAssistantRuntime', () => {
  test('selects BYOK provider client when configured and falls back cleanly when missing', () => {
    const openai = resolveAssistantRuntime({
      byoOpenAiKey: 'sk-oai',
      assistantModel: 'openai:gpt-5.4',
      assistantEffort: 'high',
    });
    expect(openai.provider).toBe('openai');
    expect(openai.model).toBe('gpt-5.4');
    expect(openai.billedTo).toBe('user');
    expect(openai.effort).toBe('high');

    const gemini = resolveAssistantRuntime({
      byoGeminiKey: 'AIza-gem',
      assistantModel: 'gemini:gemini-2.5-pro',
    });
    expect(gemini.provider).toBe('gemini');
    expect(gemini.model).toBe('gemini-2.5-pro');
    expect(gemini.billedTo).toBe('user');
    expect(gemini.effort).toBe('medium');

    const missingKey = resolveAssistantRuntime({
      byoAnthropicKey: 'sk-ant-own',
      assistantModel: 'openai:gpt-5.4',
    });
    expect(missingKey.provider).toBe('anthropic');
    expect(missingKey.model).toBe('claude-sonnet-5-5');
    expect(missingKey.billedTo).toBe('user');
  });
});
