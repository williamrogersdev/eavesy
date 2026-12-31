import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, test } from 'bun:test';
import {
  createOpenAiCompatAssistantClient,
  providerEndpoint,
  resolveAssistantRuntime,
} from './assistant-providers';
import { createOpenAiAssistantClient } from './openai-responses';
import type { ReplyStateStore } from './reply-state';

describe('providerEndpoint', () => {
  test('uses direct provider endpoints when Cloudflare AI Gateway is unconfigured', () => {
    expect(providerEndpoint('openai', {})).toBe('https://api.openai.com/v1/responses');
    expect(providerEndpoint('gemini', {})).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(providerEndpoint('openrouter', {})).toBe('https://openrouter.ai/api/v1/chat/completions');
  });

  test('routes through Cloudflare AI Gateway when CF_AI_GATEWAY_BASE_URL is configured', () => {
    const env = { CF_AI_GATEWAY_BASE_URL: 'https://gateway.ai.cloudflare.com/v1/acct/eavesy/' };
    expect(providerEndpoint('openai', env)).toBe('https://gateway.ai.cloudflare.com/v1/acct/eavesy/openai/responses');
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
      provider: 'openrouter',
      apiKey: 'sk-or-test',
      supportsThinking: true,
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
      model: 'openai/gpt-6.2-sol',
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

    expect(seenUrl).toBe('https://gateway.ai.cloudflare.com/v1/acct/eavesy/openrouter/v1/chat/completions');
    expect(seenHeaders.authorization).toBe('Bearer sk-or-test');
    expect(seenHeaders['cf-aig-authorization']).toBe('Bearer cf-secret');
    expect(seenBody.model).toBe('openai/gpt-6.2-sol');
    expect(seenBody.max_tokens).toBe(4000);
    expect(seenBody.reasoning).toEqual({ effort: 'high' });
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
      model: 'gemini-helium',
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
      model: 'openai/gpt-6.2-sol',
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
      model: 'deepseek/deepseek-v4-pro-0813',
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
      provider: 'openrouter',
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
      model: 'openai/gpt-6.2-sol',
      max_tokens: 1000,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.stop_reason).toBe('end_turn');
  });

  test('includes sanitized provider error message and redacts the API key on non-OK responses', async () => {
    const secret = 'sk-secret-key-999';
    const client = createOpenAiCompatAssistantClient({
      provider: 'openrouter',
      apiKey: secret,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { message: `Incorrect API key provided: ${secret}. Quota check failed.` } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
    });
    await expect(
      client.messages.create({
        model: 'openai/gpt-6.2-sol',
        max_tokens: 1000,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow('openrouter chat failed (401): Incorrect API key provided: [redacted]. Quota check failed.');

    const longPadding = 'x'.repeat(390);
    const plainClient = createOpenAiCompatAssistantClient({
      provider: 'gemini',
      apiKey: 'AIzaTestSecret123456',
      fetchImpl: async () =>
        new Response(`${longPadding} key=AIzaTestSecret123456 failed`, { status: 403 }),
    });
    await expect(
      plainClient.messages.create({
        model: 'gemini-helium',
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
      assistantModel: 'openai:gpt-6.2-sol',
      assistantEffort: 'high',
    });
    expect(openai.provider).toBe('openai');
    expect(openai.model).toBe('gpt-6.2-sol');
    expect(openai.billedTo).toBe('user');
    expect(openai.effort).toBe('high');

    const gemini = resolveAssistantRuntime({
      byoGeminiKey: 'AIza-gem',
      assistantModel: 'gemini:gemini-helium',
    });
    expect(gemini.provider).toBe('gemini');
    expect(gemini.model).toBe('gemini-helium');
    expect(gemini.billedTo).toBe('user');
    expect(gemini.effort).toBe('medium');

    const missingKey = resolveAssistantRuntime({
      byoAnthropicKey: 'sk-ant-own',
      assistantModel: 'openai:gpt-6.2-sol',
    });
    expect(missingKey.provider).toBe('anthropic');
    expect(missingKey.model).toBe('claude-sonnet-5-6');
    expect(missingKey.billedTo).toBe('user');
  });
});

/** A provider that answers each request with the next reply, and the bodies it was sent. */
function fakeProvider(replies: unknown[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return Response.json(replies[bodies.length - 1]);
  }) as typeof fetch;
  return { bodies, fetchImpl };
}

function memoryStore(): ReplyStateStore & { kept: Map<string, unknown> } {
  const kept = new Map<string, unknown>();
  return { kept, get: async (key) => kept.get(key) ?? null, put: async (key, value) => void kept.set(key, value) };
}

/** The next request's messages: the reply as the Mac's thread keeps it, and a result for each call. */
function answered(before: Anthropic.MessageParam[], reply: Anthropic.Message): Anthropic.MessageParam[] {
  const content = reply.content.flatMap((block): Anthropic.ContentBlockParam[] =>
    block.type === 'text' ? [{ type: 'text', text: block.text }]
      : block.type === 'tool_use' ? [{ type: 'tool_use', id: block.id, name: block.name, input: block.input }] : []);
  return [
    ...before,
    { role: 'assistant', content },
    { role: 'user', content: content.flatMap((block) => (block.type === 'tool_use' ? [{ type: 'tool_result' as const, tool_use_id: block.id, content: 'ok' }] : [])) },
  ];
}

const ASK: Anthropic.MessageParam[] = [{ role: 'user', content: 'what did I miss?' }];

describe('Gemini thought signatures', () => {
  const signed = { google: { thought_signature: 'sig-1' } };
  const reply = {
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' }, extra_content: signed },
          { id: 'c2', type: 'function', function: { name: 'b', arguments: '{}' } },
        ],
      },
    }],
  };
  const done = { choices: [{ finish_reason: 'stop', message: { content: 'Done.' } }] };
  type Sent = { role: string; tool_calls?: { id: string; extra_content?: unknown }[] };
  const callsSent = (body: Record<string, unknown>) => (body.messages as Sent[]).find((message) => message.tool_calls)?.tool_calls;

  test('go back with the call they came with', async () => {
    const provider = fakeProvider([reply, done]);
    const client = createOpenAiCompatAssistantClient({ provider: 'gemini', apiKey: 'k', replyStates: memoryStore(), fetchImpl: provider.fetchImpl });
    const first = await client.messages.create({ model: 'gemini-helium', max_tokens: 100, messages: ASK });
    await client.messages.create({ model: 'gemini-helium', max_tokens: 100, messages: answered(ASK, first) });
    const calls = callsSent(provider.bodies[1]);
    expect(calls?.[0].extra_content).toEqual(signed);
    expect(calls?.[1]).not.toHaveProperty('extra_content');
  });

  test('a reply cut off in a tool call is cut off, and its state is not kept', async () => {
    const store = memoryStore();
    const provider = fakeProvider([{ choices: [{ ...reply.choices[0], finish_reason: 'length' }] }]);
    const client = createOpenAiCompatAssistantClient({ provider: 'gemini', apiKey: 'k', replyStates: store, fetchImpl: provider.fetchImpl });
    expect((await client.messages.create({ model: 'gemini-helium', max_tokens: 100, messages: ASK })).stop_reason).toBe('max_tokens');
    expect(store.kept.size).toBe(0);
  });

  test('a lost one is replaced in the current turn only', async () => {
    const provider = fakeProvider([reply, done, done]);
    const client = createOpenAiCompatAssistantClient({ provider: 'gemini', apiKey: 'k', fetchImpl: provider.fetchImpl });
    const first = await client.messages.create({ model: 'gemini-helium', max_tokens: 100, messages: ASK });
    const next = answered(ASK, first);
    await client.messages.create({ model: 'gemini-helium', max_tokens: 100, messages: next });
    expect(callsSent(provider.bodies[1])?.[0].extra_content).toEqual({ google: { thought_signature: 'skip_thought_signature_validator' } });
    await client.messages.create({ model: 'gemini-helium', max_tokens: 100, messages: [...next, { role: 'assistant', content: 'Done.' }, ...ASK] });
    expect(callsSent(provider.bodies[2])?.[0]).not.toHaveProperty('extra_content');
  });
});

test('OpenRouter gets its reasoning back with the calls it led to', async () => {
  const details = [{ type: 'reasoning.encrypted', data: 'abc' }];
  const provider = fakeProvider([
    { choices: [{ finish_reason: 'tool_calls', message: { content: '', reasoning_details: details, tool_calls: [{ id: 'c1', function: { name: 'a', arguments: '{}' } }] } }] },
    { choices: [{ finish_reason: 'stop', message: { content: 'Done.' } }] },
  ]);
  const client = createOpenAiCompatAssistantClient({ provider: 'openrouter', apiKey: 'k', replyStates: memoryStore(), fetchImpl: provider.fetchImpl });
  const first = await client.messages.create({ model: 'openai/gpt-6.2-sol', max_tokens: 100, messages: ASK });
  await client.messages.create({ model: 'openai/gpt-6.2-sol', max_tokens: 100, messages: answered(ASK, first) });
  expect((provider.bodies[1].messages as { role: string }[])[1]).toMatchObject({ role: 'assistant', reasoning_details: details });
});

describe('createOpenAiAssistantClient', () => {
  const output = [
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc' },
    { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Looking.' }] },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'a', arguments: '{"n":1}' },
    { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'b', arguments: '{}' },
  ];
  const calling = { id: 'resp_1', status: 'completed', output, usage: { input_tokens: 7, output_tokens: 3 } };
  const done = { id: 'resp_2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }] };
  const make = (provider: ReturnType<typeof fakeProvider>, replyStates?: ReplyStateStore) =>
    createOpenAiAssistantClient({ apiKey: 'sk-test', url: 'https://api.openai.com/v1/responses', replyStates, fetchImpl: provider.fetchImpl });

  test('asks in the Responses format and reads tool calls back', async () => {
    const provider = fakeProvider([calling]);
    const reply = await make(provider).messages.create({
      model: 'gpt-6.2-sol',
      max_tokens: 4000,
      system: 'You are Eavesy.',
      output_config: { effort: 'high' },
      tools: [{ name: 'a', description: 'A', input_schema: { type: 'object', properties: {} } }],
      messages: ASK,
    });
    expect(provider.bodies[0]).toEqual({
      model: 'gpt-6.2-sol',
      store: false,
      include: ['reasoning.encrypted_content'],
      instructions: 'You are Eavesy.',
      input: [{ role: 'user', content: 'what did I miss?' }],
      max_output_tokens: 4000,
      tools: [{ type: 'function', name: 'a', description: 'A', parameters: { type: 'object', properties: {} }, strict: false }],
      reasoning: { effort: 'high' },
    });
    expect(reply.stop_reason).toBe('tool_use');
    expect(reply.content).toEqual([
      { type: 'text', text: 'Looking.', citations: [] },
      { type: 'tool_use', id: 'call_1', name: 'a', input: { n: 1 } },
      { type: 'tool_use', id: 'call_2', name: 'b', input: {} },
    ] as never);
    expect(reply.usage).toMatchObject({ input_tokens: 7, output_tokens: 3 });
  });

  test('sends OpenAI its own items back, reasoning included', async () => {
    const provider = fakeProvider([calling, done]);
    const client = make(provider, memoryStore());
    const first = await client.messages.create({ model: 'gpt-6.2-sol', max_tokens: 100, messages: ASK });
    await client.messages.create({ model: 'gpt-6.2-sol', max_tokens: 100, messages: answered(ASK, first) });
    expect(provider.bodies[1].input).toEqual([
      { role: 'user', content: 'what did I miss?' },
      ...output,
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      { type: 'function_call_output', call_id: 'call_2', output: 'ok' },
    ]);
  });

  test('sends the thread’s words and calls when the items are lost or a call was dropped', async () => {
    const provider = fakeProvider([calling, done, done]);
    const store = memoryStore();
    const client = make(provider, store);
    const first = await client.messages.create({ model: 'gpt-6.2-sol', max_tokens: 100, messages: ASK });
    const one = { ...first, content: first.content.slice(0, 2) };
    const plain = [
      { role: 'user', content: 'what did I miss?' },
      { role: 'assistant', content: 'Looking.' },
      { type: 'function_call', call_id: 'call_1', name: 'a', arguments: '{"n":1}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ];
    await client.messages.create({ model: 'gpt-6.2-sol', max_tokens: 100, messages: answered(ASK, one) });
    expect(provider.bodies[1].input).toEqual(plain);
    store.kept.clear();
    await client.messages.create({ model: 'gpt-6.2-sol', max_tokens: 100, messages: answered(ASK, one) });
    expect(provider.bodies[2].input).toEqual(plain);
  });

  test('sends pictures, the user’s and a tool’s', async () => {
    const provider = fakeProvider([done]);
    const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'QUJD' } };
    await make(provider).messages.create({
      model: 'gpt-6.2-sol',
      max_tokens: 100,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Look' }, image] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'see', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'Screen' }, image] }] },
      ],
    });
    const picture = { type: 'input_image', image_url: 'data:image/png;base64,QUJD' };
    expect(provider.bodies[0].input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Look' }, picture] },
      { type: 'function_call', call_id: 'c1', name: 'see', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'Screen' }, picture] },
    ]);
  });

  test('says why a reply failed or was stopped, without the key', async () => {
    const provider = fakeProvider([
      { status: 'failed', error: { message: 'Bad request for sk-test' }, output: [] },
      { ...calling, status: 'incomplete', incomplete_details: { reason: 'content_filter' } },
    ]);
    const client = make(provider);
    const ask = () => client.messages.create({ model: 'gpt-6.2-sol', max_tokens: 100, messages: ASK });
    await expect(ask()).rejects.toThrow('openai reply failed: Bad request for [redacted]');
    await expect(ask()).rejects.toThrow('openai reply stopped early: content_filter');
  });

  test('goes through the gateway, with its token, when one is set up', async () => {
    let seen: { url: string; headers: Headers } | undefined;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seen = { url: String(url), headers: new Headers(init?.headers) };
      return Response.json(done);
    }) as typeof fetch;
    try {
      const runtime = resolveAssistantRuntime(
        { byoOpenAiKey: 'sk-oai', assistantModel: 'openai:gpt-6.2-sol' },
        undefined,
        { CF_AI_GATEWAY_BASE_URL: 'https://gateway.ai.cloudflare.com/v1/acct/eavesy', CF_AIG_TOKEN: 'cf-secret' },
      );
      await runtime.client.messages.create({ model: runtime.model, max_tokens: 100, messages: ASK });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen?.url).toBe('https://gateway.ai.cloudflare.com/v1/acct/eavesy/openai/responses');
    expect(seen?.headers.get('authorization')).toBe('Bearer sk-oai');
    expect(seen?.headers.get('cf-aig-authorization')).toBe('Bearer cf-secret');
  });

  test('a reply cut off in a tool call is cut off, not a call to run', async () => {
    const provider = fakeProvider([{ ...calling, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }]);
    const store = memoryStore();
    const reply = await make(provider, store).messages.create({ model: 'gpt-6.2-sol', max_tokens: 100, messages: ASK });
    expect(reply.stop_reason).toBe('max_tokens');
    expect(store.kept.size).toBe(0);
  });
});
