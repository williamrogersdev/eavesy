// Stands in for the Claude and OpenAI model services, so the real Claude Code and Codex run with no
// account. It asks for Eavesy's check_in once, then answers, and keeps what each agent sent it.

export interface Asked {
  app: 'claude' | 'codex';
  body: string;
}

type Block = { type?: string; name?: string; tools?: Block[] };

const event = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
const stream = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });
const ARGS = (app: string) => JSON.stringify({ agent: app, doing: 'Trying the connection' });

/** Claude Code may hold a connection's tools back until the model looks them up. */
function claudeCall(body: { tools?: Block[]; messages?: unknown }): { name: string; input: object } | undefined {
  const sent = JSON.stringify(body.messages);
  const has = (name: string) => body.tools?.some((tool) => tool.name === name) === true;
  const did = (name: string) => new RegExp(`"type":"tool_use"[^{}]*"name":"${name}"`).test(sent);
  if (has('mcp__eavesy__check_in') && !did('mcp__eavesy__check_in')) return { name: 'mcp__eavesy__check_in', input: JSON.parse(ARGS('Claude Code')) as object };
  if (has('ToolSearch') && sent.includes('mcp__eavesy__check_in') && !did('ToolSearch')) return { name: 'ToolSearch', input: { query: 'select:mcp__eavesy__check_in' } };
  return undefined;
}

function claude(body: { tools?: Block[]; messages?: unknown; stream?: boolean; model?: string }): Response {
  const call = claudeCall(body);
  const id = `toolu_${call?.name}`;
  const block = call ? { type: 'tool_use', id, name: call.name, input: {} } : { type: 'text', text: '' };
  const delta = call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } : { type: 'text_delta', text: 'Done.' };
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [] as object[], stop_reason: null as string | null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  const stop = call ? 'tool_use' : 'end_turn';
  if (!body.stream) return Response.json({ ...message, content: [call ? { ...block, input: call.input } : { type: 'text', text: 'Done.' }], stop_reason: stop });
  return stream([
    event('message_start', { message }),
    event('content_block_start', { index: 0, content_block: block }),
    event('content_block_delta', { index: 0, delta }),
    event('content_block_stop', { index: 0 }),
    event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', {}),
  ].join(''));
}

/** Codex has the model write JavaScript that calls the tools, or offers them one by one, depending on its version. */
function codexCall(sent: string): object | undefined {
  if (!sent.includes('mcp__eavesy') || /"(custom_tool|function)_call_output"/.test(sent)) return undefined;
  if (/"type":"custom","name":"exec"/.test(sent)) {
    return { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_1', name: 'exec', input: `text(await tools.mcp__eavesy__check_in(${ARGS('Codex')}))`, status: 'completed' };
  }
  const tool = sent.includes('"name":"mcp__eavesy__check_in"') ? { name: 'mcp__eavesy__check_in' } : { name: 'check_in', namespace: 'mcp__eavesy' };
  return { type: 'function_call', id: 'fc_1', call_id: 'call_1', ...tool, arguments: ARGS('Codex'), status: 'completed' };
}

function codex(sent: string): Response {
  const item = codexCall(sent) ?? { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] };
  return stream([
    event('response.created', { response: { id: 'resp_1' } }),
    event('response.output_item.done', { output_index: 0, item }),
    event('response.completed', { response: { id: 'resp_1', usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }),
  ].join(''));
}

export function startModel() {
  const asked: Asked[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method !== 'POST') return Response.json({ data: [], models: [] });
      const encoding = request.headers.get('content-encoding');
      const bytes = new Uint8Array(await request.arrayBuffer());
      const body = new TextDecoder().decode(encoding === 'zstd' ? Bun.zstdDecompressSync(bytes) : encoding === 'gzip' ? Bun.gunzipSync(bytes) : bytes);
      if (pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 1 });
      if (pathname.endsWith('/messages')) {
        asked.push({ app: 'claude', body });
        return claude(JSON.parse(body) as Parameters<typeof claude>[0]);
      }
      if (pathname.endsWith('/responses')) {
        asked.push({ app: 'codex', body });
        return codex(body);
      }
      return Response.json({});
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, asked, stop: () => server.stop(true) };
}
