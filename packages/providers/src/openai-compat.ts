import type { ChatChunk, ChatRequest, ChatResponse, EmbeddingsRequest, EmbeddingsResponse, FinishReason, ToolCall, Usage } from '@gw/shared';
import { parseSse, send } from './http.ts';
import { now, ProviderError, type PreparedRequest, type ProviderAdapter, type UpstreamTarget } from './types.ts';

/** Re-throws network errors from the body stream (e.g. "terminated") as a ProviderError. */
async function* guard<T>(it: AsyncGenerator<T>): AsyncGenerator<T> {
  try {
    yield* it;
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(502, 'Upstream stream ended unexpectedly');
  }
}

const FINISH = new Set(['stop', 'length', 'tool_calls', 'content_filter']);
const finish = (f: unknown): FinishReason => (typeof f === 'string' && FINISH.has(f) ? (f as FinishReason) : f == null ? null : 'stop');

function usageOf(u: unknown): Usage | undefined {
  if (!u || typeof u !== 'object') return undefined;
  const x = u as Record<string, unknown>;
  const p = Number(x.prompt_tokens ?? 0);
  const c = Number(x.completion_tokens ?? 0);
  if (!Number.isFinite(p) || !Number.isFinite(c)) return undefined;
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

function toolCallsOf(v: unknown): ToolCall[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.map((t: { id?: unknown; function?: { name?: unknown; arguments?: unknown } }) => ({
    id: String(t.id ?? ''),
    type: 'function' as const,
    function: { name: String(t.function?.name ?? ''), arguments: String(t.function?.arguments ?? '') },
  }));
}

/**
 * Generic OpenAI-compatible host (also used for the deterministic mock provider).
 * Only allow-listed fields are sent; `stream_options.include_usage` is forced so streams report usage.
 */
export class OpenAiCompatAdapter implements ProviderAdapter {
  prepareChat(req: ChatRequest, t: UpstreamTarget): PreparedRequest {
    const { model: _m, max_completion_tokens: _mc, stream_options: _so, n: _n, ...rest } = req;
    const body: Record<string, unknown> = { ...rest, model: t.upstreamModel, max_tokens: req.max_tokens };
    if (req.stream) body.stream_options = { include_usage: true };
    // NVIDIA's hosted Nemotron models think before answering by default. That reasoning is billed as output but
    // never returned (the gateway relays `content` only), so a small max_tokens is spent before any answer appears.
    // Turn it off there; the reply is the same answer, far sooner and cheaper.
    if (/(^|\.)api\.nvidia\.com$/.test(new URL(t.baseUrl).hostname) && /nemotron/i.test(t.upstreamModel)) body.chat_template_kwargs = { enable_thinking: false };
    return {
      method: 'POST',
      url: `${t.baseUrl.replace(/\/$/, '')}/chat/completions`,
      headers: { 'content-type': 'application/json', accept: req.stream ? 'text/event-stream' : 'application/json', ...(t.apiKey ? { authorization: `Bearer ${t.apiKey}` } : {}) },
      body,
    };
  }

  async chat(req: ChatRequest, t: UpstreamTarget, signal: AbortSignal): Promise<ChatResponse> {
    const res = await send(this.prepareChat({ ...req, stream: false }, t), signal);
    const j = (await res.json().catch(() => {
      throw new ProviderError(502, 'Upstream returned invalid JSON');
    })) as { choices?: unknown[]; usage?: unknown };
    const choices = (Array.isArray(j.choices) ? j.choices : []).map((c, i) => {
      const x = c as { index?: number; message?: { content?: unknown; tool_calls?: unknown; refusal?: unknown }; finish_reason?: unknown };
      const tc = toolCallsOf(x.message?.tool_calls);
      return {
        index: typeof x.index === 'number' ? x.index : i,
        message: {
          role: 'assistant' as const,
          content: typeof x.message?.content === 'string' ? x.message.content : null,
          ...(tc ? { tool_calls: tc } : {}),
          ...(typeof x.message?.refusal === 'string' ? { refusal: x.message.refusal } : {}),
        },
        finish_reason: finish(x.finish_reason),
      };
    });
    const usage = usageOf(j.usage);
    if (!usage) throw new ProviderError(502, 'Upstream response is missing usage', false);
    return { id: '', object: 'chat.completion', created: now(), model: t.upstreamModel, choices, usage };
  }

  async chatStream(req: ChatRequest, t: UpstreamTarget, signal: AbortSignal): Promise<AsyncIterable<ChatChunk>> {
    const res = await send(this.prepareChat({ ...req, stream: true }, t), signal);
    return (async function* () {
      // A stream that ends without [DONE] (connection dropped) is an upstream failure, not a normal end.
      let events: AsyncGenerator<{ event: string | undefined; data: string }>;
      try {
        events = parseSse(res.body);
      } catch {
        throw new ProviderError(502, 'Upstream stream ended unexpectedly');
      }
      for await (const ev of guard(events)) {
        if (ev.data === '[DONE]') return;
        let j: { choices?: unknown[]; usage?: unknown };
        try {
          j = JSON.parse(ev.data);
        } catch {
          throw new ProviderError(502, 'Upstream sent an invalid stream event', false);
        }
        const choices = (Array.isArray(j.choices) ? j.choices : []).map((c, i) => {
          const x = c as { index?: number; delta?: { role?: unknown; content?: unknown; tool_calls?: unknown; refusal?: unknown }; finish_reason?: unknown };
          const d: ChatChunk['choices'][number]['delta'] = {};
          if (x.delta?.role === 'assistant') d.role = 'assistant';
          if (typeof x.delta?.content === 'string') d.content = x.delta.content;
          if (typeof x.delta?.refusal === 'string') d.refusal = x.delta.refusal;
          if (Array.isArray(x.delta?.tool_calls)) {
            d.tool_calls = (x.delta.tool_calls as Array<Record<string, unknown>>).map((tc, k) => {
              const fn = tc.function as { name?: unknown; arguments?: unknown } | undefined;
              return {
                index: typeof tc.index === 'number' ? tc.index : k,
                ...(typeof tc.id === 'string' ? { id: tc.id, type: 'function' as const } : {}),
                function: {
                  ...(typeof fn?.name === 'string' ? { name: fn.name } : {}),
                  ...(typeof fn?.arguments === 'string' ? { arguments: fn.arguments } : {}),
                },
              };
            });
          }
          return { index: typeof x.index === 'number' ? x.index : i, delta: d, finish_reason: finish(x.finish_reason) };
        });
        const usage = usageOf(j.usage);
        yield { id: '', object: 'chat.completion.chunk', created: now(), model: t.upstreamModel, choices, ...(usage ? { usage } : {}) };
      }
      throw new ProviderError(502, 'Upstream stream ended unexpectedly');
    })();
  }

  async embeddings(req: EmbeddingsRequest, t: UpstreamTarget, signal: AbortSignal): Promise<EmbeddingsResponse> {
    // NVIDIA's hosted embedders are asymmetric and reject calls without input_type; plain OpenAI clients never send it,
    // so default to 'query' there. Other hosts only get input_type when the client sent it.
    const nvidia = /(^|\.)api\.nvidia\.com$/.test(new URL(t.baseUrl).hostname);
    const body: Record<string, unknown> = { ...req, model: t.upstreamModel };
    if (nvidia && !req.input_type) body.input_type = 'query';
    const p: PreparedRequest = {
      method: 'POST',
      url: `${t.baseUrl.replace(/\/$/, '')}/embeddings`,
      headers: { 'content-type': 'application/json', ...(t.apiKey ? { authorization: `Bearer ${t.apiKey}` } : {}) },
      body,
    };
    const res = await send(p, signal);
    const j = (await res.json()) as { data?: Array<{ index?: number; embedding?: unknown }>; usage?: { prompt_tokens?: number } };
    const data = (j.data ?? []).map((d, i) => ({
      object: 'embedding' as const,
      index: typeof d.index === 'number' ? d.index : i,
      embedding: Array.isArray(d.embedding) ? (d.embedding as number[]) : String(d.embedding ?? ''),
    }));
    const pt = Number(j.usage?.prompt_tokens);
    if (!Number.isFinite(pt)) throw new ProviderError(502, 'Upstream response is missing usage', false);
    return { object: 'list', model: t.upstreamModel, data, usage: { prompt_tokens: pt, total_tokens: pt } };
  }
}
