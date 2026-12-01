import Anthropic from '@anthropic-ai/sdk';
import type { ChatChunk, ChatMessage, ChatRequest, ChatResponse, FinishReason, ToolCall } from '@gw/shared';
import { now, ProviderError, upstreamMessage, type PreparedRequest, type ProviderAdapter, type UpstreamTarget } from './types.ts';

type MediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
const DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/;

const textOf = (c: string | Array<{ type: 'text'; text: string }>) => (typeof c === 'string' ? c : c.map((p) => p.text).join('\n'));

function imageBlock(url: string): Anthropic.ImageBlockParam {
  const m = DATA_URL.exec(url);
  if (m) return { type: 'image', source: { type: 'base64', media_type: m[1] as MediaType, data: m[2]! } };
  if (!/^https:\/\//.test(url)) throw new ProviderError(400, 'image_url must be https:// or a base64 data: URL', false);
  return { type: 'image', source: { type: 'url', url } };
}

function parseArgs(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v };
  } catch {
    throw new ProviderError(400, 'tool_calls[].function.arguments must be valid JSON', false);
  }
}

/**
 * OpenAI chat request -> Anthropic Messages params.
 * Notes on current Claude models (see docs): sampling params (temperature/top_p) and forced tool_choice
 * ("required"/named) are rejected, so they are dropped / mapped to auto; structured outputs use
 * `output_config.format` with a JSON schema.
 */
export function toAnthropic(req: ChatRequest, upstreamModel: string): Anthropic.MessageCreateParamsNonStreaming {
  const system: string[] = [];
  const messages: Anthropic.MessageParam[] = [];
  const push = (role: 'user' | 'assistant', blocks: Anthropic.ContentBlockParam[]) => {
    const last = messages[messages.length - 1];
    // Merge consecutive same-role turns (keeps all tool_result blocks for parallel calls in ONE user message).
    if (last && last.role === role && Array.isArray(last.content)) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };

  for (const m of req.messages as ChatMessage[]) {
    switch (m.role) {
      case 'system':
      case 'developer':
        system.push(textOf(m.content));
        break;
      case 'user':
        push(
          'user',
          typeof m.content === 'string'
            ? [{ type: 'text', text: m.content }]
            : m.content.map((p) => (p.type === 'text' ? ({ type: 'text', text: p.text } as const) : imageBlock(p.image_url.url))),
        );
        break;
      case 'assistant': {
        const blocks: Anthropic.ContentBlockParam[] = [];
        const t = m.content == null ? '' : textOf(m.content);
        if (t) blocks.push({ type: 'text', text: t });
        for (const tc of m.tool_calls ?? []) blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parseArgs(tc.function.arguments) });
        if (blocks.length) push('assistant', blocks);
        break;
      }
      case 'tool':
        push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: textOf(m.content) }]);
        break;
    }
  }

  if (req.response_format?.type === 'json_object') system.push('Respond with a single valid JSON object and nothing else.');

  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model: upstreamModel,
    max_tokens: req.max_tokens ?? 1024,
    messages,
  };
  if (system.length) params.system = system.join('\n\n');
  if (req.stop) params.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  if (req.tools?.length && req.tool_choice !== 'none') {
    params.tools = req.tools.map((t) => ({
      name: t.function.name,
      ...(t.function.description ? { description: t.function.description } : {}),
      input_schema: (t.function.parameters ?? { type: 'object', properties: {} }) as Anthropic.Tool.InputSchema,
      ...(t.function.strict ? { strict: true } : {}),
    }));
    params.tool_choice = { type: 'auto', ...(req.parallel_tool_calls === false ? { disable_parallel_tool_use: true } : {}) };
  }
  if (req.response_format?.type === 'json_schema' && req.response_format.json_schema.schema) {
    params.output_config = { format: { type: 'json_schema', schema: req.response_format.json_schema.schema } };
  }
  return params;
}

const STOP: Record<string, FinishReason> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  pause_turn: 'stop',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};
const finishOf = (r: string | null | undefined): FinishReason => (r ? (STOP[r] ?? 'stop') : null);

/** Anthropic counts cached input separately; all of it is billable input for us. */
function inputTokens(u: { input_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null }): number {
  return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
}

function mapError(e: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return e;
  if (e instanceof ProviderError) return e;
  if (e instanceof Anthropic.APIError && typeof e.status === 'number') return new ProviderError(e.status, upstreamMessage(e.error, e.status));
  return new ProviderError(0, 'Upstream provider unavailable');
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly #clients = new Map<string, Anthropic>();
  readonly #fetch: typeof fetch | undefined;

  constructor(opts: { fetch?: typeof fetch } = {}) {
    this.#fetch = opts.fetch;
  }

  #client(t: UpstreamTarget): Anthropic {
    const k = `${t.baseUrl}|${t.apiKey ?? ''}`;
    let c = this.#clients.get(k);
    if (!c) {
      // maxRetries 0: the router owns retries/fallback across providers.
      c = new Anthropic({ apiKey: t.apiKey ?? 'missing', baseURL: t.baseUrl, maxRetries: 0, timeout: 600_000, ...(this.#fetch ? { fetch: this.#fetch } : {}) });
      this.#clients.set(k, c);
    }
    return c;
  }

  prepareChat(req: ChatRequest, t: UpstreamTarget): PreparedRequest {
    return {
      method: 'POST',
      url: `${t.baseUrl.replace(/\/$/, '')}/v1/messages`,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${t.apiKey ?? ''}`, 'anthropic-version': '(set by the official SDK)' },
      body: { ...toAnthropic(req, t.upstreamModel), ...(req.stream ? { stream: true } : {}) },
    };
  }

  async chat(req: ChatRequest, t: UpstreamTarget, signal: AbortSignal): Promise<ChatResponse> {
    let msg: Anthropic.Message;
    try {
      msg = await this.#client(t).messages.create(toAnthropic(req, t.upstreamModel), { signal });
    } catch (e) {
      throw mapError(e, signal);
    }
    let text = '';
    const toolCalls: ToolCall[] = [];
    for (const b of msg.content) {
      if (b.type === 'text') text += b.text;
      else if (b.type === 'tool_use') toolCalls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
      // thinking / redacted_thinking / server-tool blocks are not part of the OpenAI surface: dropped.
    }
    const pin = inputTokens(msg.usage);
    const pout = msg.usage.output_tokens ?? 0;
    return {
      id: '',
      object: 'chat.completion',
      created: now(),
      model: t.upstreamModel,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text || (toolCalls.length ? null : ''), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
          finish_reason: finishOf(msg.stop_reason),
        },
      ],
      usage: { prompt_tokens: pin, completion_tokens: pout, total_tokens: pin + pout },
    };
  }

  async chatStream(req: ChatRequest, t: UpstreamTarget, signal: AbortSignal): Promise<AsyncIterable<ChatChunk>> {
    let stream: AsyncIterable<Anthropic.RawMessageStreamEvent>;
    try {
      stream = await this.#client(t).messages.create({ ...toAnthropic(req, t.upstreamModel), stream: true }, { signal });
    } catch (e) {
      throw mapError(e, signal);
    }
    const model = t.upstreamModel;
    return (async function* () {
      const chunk = (delta: ChatChunk['choices'][number]['delta'], finish: FinishReason = null): ChatChunk => ({
        id: '',
        object: 'chat.completion.chunk',
        created: now(),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const toolIndex = new Map<number, number>();
      let pin = 0;
      let pout = 0;
      let finish: FinishReason = null;
      try {
        for await (const ev of stream) {
          switch (ev.type) {
            case 'message_start':
              pin = inputTokens(ev.message.usage);
              pout = ev.message.usage.output_tokens ?? 0;
              yield chunk({ role: 'assistant' });
              break;
            case 'content_block_start':
              if (ev.content_block.type === 'tool_use') {
                const idx = toolIndex.size;
                toolIndex.set(ev.index, idx);
                yield chunk({ tool_calls: [{ index: idx, id: ev.content_block.id, type: 'function', function: { name: ev.content_block.name, arguments: '' } }] });
              }
              break;
            case 'content_block_delta':
              if (ev.delta.type === 'text_delta') yield chunk({ content: ev.delta.text });
              else if (ev.delta.type === 'input_json_delta') {
                const idx = toolIndex.get(ev.index);
                if (idx !== undefined) yield chunk({ tool_calls: [{ index: idx, function: { arguments: ev.delta.partial_json } }] });
              }
              break;
            case 'message_delta':
              finish = finishOf(ev.delta.stop_reason);
              // usage in message_delta is cumulative
              pout = Math.max(pout, ev.usage.output_tokens ?? 0);
              if (ev.usage.input_tokens != null) pin = Math.max(pin, inputTokens(ev.usage));
              break;
            case 'message_stop': {
              const last = chunk({}, finish ?? 'stop');
              last.usage = { prompt_tokens: pin, completion_tokens: pout, total_tokens: pin + pout };
              yield last;
              return;
            }
          }
        }
      } catch (e) {
        throw mapError(e, signal);
      }
    })();
  }
}
