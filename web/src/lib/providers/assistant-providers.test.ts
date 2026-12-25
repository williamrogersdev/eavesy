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

  test('a picture in a tool result follows the results as the user\'s', async () => {
    let body: { messages: { role: string; content: unknown }[] } = { messages: [] };
    const client = createOpenAiCompatAssistantClient({
      provider: 'openai',
      apiKey: 'sk-test-openai',
      env: {},
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body)) as typeof body;
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'A chart.' } }] }), { status: 200 });
      },
    });
    await client.messages.create({
      model: 'gpt-5.4',
      max_tokens: 100,
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'app_picture', input: {} }, { type: 'tool_use', id: 'b', name: 'app_look', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'Took a picture' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }] },
            { type: 'tool_result', tool_use_id: 'b', content: 'Read' },
          ],
        },
      ],
    });
    expect(body.messages.map((message) => message.role)).toEqual(['assistant', 'tool', 'tool', 'user']);
    expect(body.messages[1].content).toBe('Took a picture');
    expect(body.messages[3].content).toEqual([{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }]);
  });

  test('sends reasoning_effort for Gemini thinking, reasoning.effort for OpenRouter thinking, and neither for non-thinking OpenRouter', async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const sentHeaders: Record<string, string>[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      sentHeaders.push((init?.headers ?? {}) as Record<string, string>);
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: 'c1',
          choices: [{ finish_reason: 'stop', message: { content: 'Done.' } }],
          usage: { prompt_tokens: 42, completion_tokens: 17 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const gemini = createOpenAiCompatAssistantClient({
      provider: 'gemini',
      apiKey: 'AIza-test',
      supportsThinking: true,
      env: { CF_AIG_TOKEN: 'cf-secret' },
      fetchImpl: mockFetch,
    });
    const geminiMsg = await gemini.messages.create({
      model: 'gemini-2.5-pro',
      max_tokens: 4000,
      output_config: { effort: 'high' } as never,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this screen' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
          ],
        },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 's' } as never] },
      ],
    });

    const openrouterThinking = createOpenAiCompatAssistantClient({
      provider: 'openrouter',
      apiKey: 'sk-or-test',
      supportsThinking: true,
      fetchImpl: mockFetch,
    });
    await openrouterThinking.messages.create({
      model: 'openai/gpt-5.4',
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

    // F2: cf-aig-authorization must not leak to direct provider URLs when CF_AI_GATEWAY_BASE_URL is unset
    expect('cf-aig-authorization' in (sentHeaders[0] ?? {})).toBe(false);
    // F3: Gemini uses reasoning_effort; OpenRouter thinking uses reasoning: { effort }; non-thinking omits both
    expect(sentBodies[0]?.reasoning_effort).toBe('high');
    expect(sentBodies[1]?.reasoning).toEqual({ effort: 'high' });
    expect('reasoning_effort' in (sentBodies[1] ?? {})).toBe(false);
    expect('reasoning_effort' in (sentBodies[2] ?? {})).toBe(false);
    expect('reasoning' in (sentBodies[2] ?? {})).toBe(false);
    // F5 + F19: image blocks preserved as image_url; empty assistant turn becomes '' instead of null
    const geminiMsgs = sentBodies[0]?.messages as { role: string; content: unknown }[];
    expect(geminiMsgs[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Look at this screen' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
      ],
    });
    expect(geminiMsgs[1]).toEqual({ role: 'assistant', content: '' });
    // F8: usage mapped from prompt_tokens/completion_tokens
    expect(geminiMsg.usage.input_tokens).toBe(42);
    expect(geminiMsg.usage.output_tokens).toBe(17);
  });

  test('uses end_turn when tool_calls entries lack function names instead of returning empty tool_use', async () => {
    const client = createOpenAiCompatAssistantClient({
      provider: 'openai',
      apiKey: 'sk-test',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            id: 'c2',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: { content: 'Done', tool_calls: [{ id: 'bad', type: 'function', function: { name: '' } }] },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    const res = await client.messages.create({
      model: 'gpt-4.1',
      max_tokens: 1000,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.stop_reason).toBe('end_turn');
  });

  test('includes sanitized provider error message and redacts the API key on non-OK responses', async () => {
    const secret = 'sk-secret-key-999';
    const client = createOpenAiCompatAssistantClient({
      provider: 'openai',
      apiKey: secret,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { message: `Incorrect API key provided: ${secret}. Quota check failed.` } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
    });
    await expect(
      client.messages.create({
        model: 'gpt-5.4',
        max_tokens: 1000,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow('openai chat failed (401): Incorrect API key provided: [redacted]. Quota check failed.');

    const longPadding = 'x'.repeat(390);
    const plainClient = createOpenAiCompatAssistantClient({
      provider: 'gemini',
      apiKey: 'AIzaTestSecret123456',
      fetchImpl: async () =>
        new Response(`${longPadding} key=AIzaTestSecret123456 failed`, { status: 403 }),
    });
    await expect(
      plainClient.messages.create({
        model: 'gemini-2.5-pro',
        max_tokens: 1000,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow(/^gemini chat failed \(403\): x{190,200}$/);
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
