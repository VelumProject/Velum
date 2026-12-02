import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { ChatChunk, ChatRequest } from '@gw/shared';
import { AnthropicAdapter, GoogleAdapter, OpenAiCompatAdapter, parseSse, ProviderError, toAnthropic, toGemini, type UpstreamTarget } from '../src/index.ts';

let seen: { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
let server: Server;
let base = '';

const sse = (events: Array<[string, unknown]>) => events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');

/** Speaks the Anthropic Messages wire format (JSON + SSE) and the Gemini generateContent format. */
beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    seen.push({ url: req.url ?? '', headers: req.headers, body });
    const model = String(body.model ?? '');
    if (req.url?.startsWith('/v1/messages')) {
      if (model === 'overloaded') return res.writeHead(529, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
      if (model === 'badreq') return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: too large' } }));
      const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 5, output_tokens: 7 };
      if (!body.stream) {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model,
            content: [
              { type: 'thinking', thinking: '', signature: 'sig' },
              { type: 'text', text: 'Checking the weather.' },
              { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } },
            ],
            stop_reason: 'tool_use',
            stop_sequence: null,
            usage,
          }),
        );
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(
        sse([
          ['message_start', { type: 'message_start', message: { id: 'msg_2', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'secret reasoning' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hel' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'lo' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 1 }],
          ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_9', name: 'lookup', input: {} } }],
          ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"x"}' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 2 }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } }],
          ['message_stop', { type: 'message_stop' }],
        ]),
      );
    }
    if (req.url?.includes(':generateContent')) {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'thinking...', thought: true }, { text: 'Bonjour' }, { functionCall: { name: 'f', args: { a: 1 } } }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4, thoughtsTokenCount: 6 },
        }),
      );
    }
    if (req.url?.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Bon' }] } }] })}\r\n\r\n` +
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'jour' }] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } })}\r\n\r\n`,
      );
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});

const target = (kind: UpstreamTarget['kind'], upstreamModel: string, path = ''): UpstreamTarget => ({ providerId: kind, kind, baseUrl: base + path, apiKey: 'pooled-key-1', upstreamModel });
const signal = () => new AbortController().signal;
const collect = async (it: AsyncIterable<ChatChunk>) => {
  const out: ChatChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
};

const toolConversation: ChatRequest = {
  model: 'x',
  max_tokens: 100,
  temperature: 0.2,
  top_p: 0.9,
  stop: 'END',
  tool_choice: 'required',
  parallel_tool_calls: false,
  messages: [
    { role: 'system', content: 'Be terse.' },
    { role: 'developer', content: [{ type: 'text', text: 'Use tools.' }] },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Compare these' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        { type: 'image_url', image_url: { url: 'https://example.com/a.jpg' } },
      ],
    },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'w', arguments: '{"city":"Paris"}' } }, { id: 'c2', type: 'function', function: { name: 'w', arguments: '{"city":"Rome"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'sunny' },
    { role: 'tool', tool_call_id: 'c2', content: 'rain' },
  ],
  tools: [{ type: 'function', function: { name: 'w', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
  response_format: { type: 'json_schema', json_schema: { name: 's', schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false } } },
};

describe('Anthropic adapter (official SDK)', () => {
  it('maps OpenAI requests to Messages params', () => {
    const p = toAnthropic(toolConversation, 'claude-opus-5-5') as unknown as Record<string, unknown>;
    expect(p.system).toBe('Be terse.\n\nUse tools.');
    expect(p).not.toHaveProperty('temperature'); // rejected by current Claude models
    expect(p).not.toHaveProperty('top_p');
    expect(p.stop_sequences).toEqual(['END']);
    expect(p.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true }); // forced choice is rejected upstream
    const rf = toolConversation.response_format;
    expect(p.output_config).toEqual({ format: { type: 'json_schema', schema: rf?.type === 'json_schema' ? rf.json_schema.schema : undefined } });
    const msgs = p.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(msgs[0]!.content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } });
    expect(msgs[0]!.content[2]).toEqual({ type: 'image', source: { type: 'url', url: 'https://example.com/a.jpg' } });
    expect(msgs[1]!.content).toEqual([
      { type: 'tool_use', id: 'c1', name: 'w', input: { city: 'Paris' } },
      { type: 'tool_use', id: 'c2', name: 'w', input: { city: 'Rome' } },
    ]);
    // parallel tool results must share ONE user message
    expect(msgs[2]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'c1', content: 'sunny' },
      { type: 'tool_result', tool_use_id: 'c2', content: 'rain' },
    ]);
  });

  it('rejects non-https image URLs and invalid tool arguments', () => {
    expect(() => toAnthropic({ model: 'x', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://x/a.png' } }] }] }, 'm')).toThrow(ProviderError);
    expect(() => toAnthropic({ model: 'x', messages: [{ role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: '{bad' } }] }] }, 'm')).toThrow(/valid JSON/);
  });

  it('non-stream: text + tool_use -> OpenAI message, thinking dropped, cached input billed', async () => {
    seen = [];
    const a = new AnthropicAdapter();
    const r = await a.chat({ model: 'x', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] }, target('anthropic', 'claude-opus-5-5'), signal());
    expect(r.choices[0]).toEqual({
      index: 0,
      message: { role: 'assistant', content: 'Checking the weather.', tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] },
      finish_reason: 'tool_calls',
    });
    expect(r.usage).toEqual({ prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 });
    const req = seen.at(-1)!;
    expect(req.url).toBe('/v1/messages');
    expect(req.headers.authorization).toBe('Bearer pooled-key-1');
    expect(req.headers['anthropic-version']).toBeTruthy();
    // nothing about the end user can be in here: the request is built from scratch by the SDK
    expect(Object.keys(req.headers).filter((h) => /forwarded|cookie|x-real-ip/i.test(h))).toEqual([]);
    expect(req.body).toMatchObject({ model: 'claude-opus-5-5', max_tokens: 50 });
  });

  it('stream: maps events to OpenAI chunks with tool-call deltas and cumulative usage', async () => {
    const a = new AnthropicAdapter();
    const chunks = await collect(await a.chatStream({ model: 'x', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] }, target('anthropic', 'm'), signal()));
    const deltas = chunks.map((c) => c.choices[0]!.delta);
    expect(deltas[0]).toEqual({ role: 'assistant' });
    expect(deltas.map((d) => d.content ?? '').join('')).toBe('Hello');
    expect(JSON.stringify(chunks)).not.toContain('secret reasoning');
    const tc = deltas.flatMap((d) => d.tool_calls ?? []);
    expect(tc[0]).toEqual({ index: 0, id: 'toolu_9', type: 'function', function: { name: 'lookup', arguments: '' } });
    expect(tc.slice(1).map((t) => t.function?.arguments).join('')).toBe('{"q":"x"}');
    const last = chunks.at(-1)!;
    expect(last.choices[0]!.finish_reason).toBe('tool_calls');
    expect(last.usage).toEqual({ prompt_tokens: 15, completion_tokens: 12, total_tokens: 27 });
  });

  it('maps errors: 529 retryable, 400 not, connection refused retryable', async () => {
    const a = new AnthropicAdapter();
    const req: ChatRequest = { model: 'x', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] };
    await expect(a.chat(req, target('anthropic', 'overloaded'), signal())).rejects.toMatchObject({ status: 529, retryable: true, message: 'Upstream provider unavailable' });
    await expect(a.chat(req, target('anthropic', 'badreq'), signal())).rejects.toMatchObject({ status: 400, retryable: false, message: 'max_tokens: too large' });
    await expect(a.chatStream(req, target('anthropic', 'overloaded'), signal())).rejects.toMatchObject({ retryable: true });
    await expect(a.chat(req, { ...target('anthropic', 'm'), baseUrl: 'http://127.0.0.1:1' }, signal())).rejects.toMatchObject({ status: 0, retryable: true });
  });
});

describe('Google adapter', () => {
  it('maps tool round-trips by name and JSON schema output', () => {
    const b = toGemini({ ...toolConversation, messages: toolConversation.messages.filter((m) => !(m.role === 'user' && Array.isArray(m.content))) }) as Record<string, any>;
    expect(b.systemInstruction).toEqual({ parts: [{ text: 'Be terse.\n\nUse tools.' }] });
    expect(b.contents[0].parts[0]).toEqual({ functionCall: { name: 'w', args: { city: 'Paris' } } });
    expect(b.contents[1]).toEqual({ role: 'user', parts: [{ functionResponse: { name: 'w', response: { content: 'sunny' } } }, { functionResponse: { name: 'w', response: { content: 'rain' } } }] });
    expect(b.generationConfig).toMatchObject({ maxOutputTokens: 100, temperature: 0.2, topP: 0.9, stopSequences: ['END'], responseMimeType: 'application/json' });
    expect(b.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });
    expect(() => toGemini({ model: 'x', messages: [{ role: 'tool', tool_call_id: 'zz', content: 'x' }] })).toThrow(/unknown tool_call_id/);
  });

  it('non-stream and stream, thoughts excluded from text but billed', async () => {
    const g = new GoogleAdapter();
    const t = target('google', 'gemini-x', '/v1beta');
    const r = await g.chat({ model: 'x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, t, signal());
    expect(r.choices[0]!.message.content).toBe('Bonjour');
    expect(r.choices[0]!.finish_reason).toBe('tool_calls');
    expect(r.usage).toEqual({ prompt_tokens: 11, completion_tokens: 10, total_tokens: 21 });
    expect(seen.at(-1)!.headers['x-goog-api-key']).toBe('pooled-key-1');
    const chunks = await collect(await g.chatStream({ model: 'x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, t, signal()));
    expect(chunks.map((c) => c.choices[0]!.delta.content ?? '').join('')).toBe('Bonjour');
    expect(chunks.at(-1)).toMatchObject({ choices: [{ finish_reason: 'length' }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
  });
});

describe('SSE parser', () => {
  it('is independent of network chunk boundaries', async () => {
    const payload = 'event: a\ndata: {"x":1}\n\n: comment\n\ndata: line1\ndata: line2\n\r\ndata: [DONE]\n\n';
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 40 }), async (cuts) => {
        const bytes = new TextEncoder().encode(payload);
        const parts: Uint8Array[] = [];
        let i = 0;
        for (const c of cuts) {
          if (i >= bytes.length) break;
          parts.push(bytes.slice(i, i + c));
          i += c;
        }
        if (i < bytes.length) parts.push(bytes.slice(i));
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            for (const p of parts) ctrl.enqueue(p);
            ctrl.close();
          },
        });
        const out = [];
        for await (const e of parseSse(stream)) out.push(e);
        expect(out).toEqual([
          { event: 'a', data: '{"x":1}' },
          { event: undefined, data: 'line1\nline2' },
          { event: undefined, data: '[DONE]' },
        ]);
      }),
    );
  });
});

describe('OpenAI-compatible adapter on NVIDIA', () => {
  const msg = { model: 'x', messages: [{ role: 'user' as const, content: 'hi' }], max_tokens: 64 } as ChatRequest;
  const target = (baseUrl: string, upstreamModel: string) => ({ providerId: 'nvidia', baseUrl, upstreamModel, apiKey: 'k' }) as UpstreamTarget;
  it('turns Nemotron thinking off on NVIDIA hosts only', () => {
    const a = new OpenAiCompatAdapter();
    expect(a.prepareChat(msg, target('https://integrate.api.nvidia.com/v1', 'nvidia/nemotron-3.5-lightning-30b-a3b')).body).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    expect(a.prepareChat(msg, target('https://integrate.api.nvidia.com/v1', 'mistralai/mistral-large-4-1t-a52b')).body).not.toHaveProperty('chat_template_kwargs');
    expect(a.prepareChat(msg, target('http://127.0.0.1:11434/v1', 'nemotron-mini')).body).not.toHaveProperty('chat_template_kwargs');
  });
});
