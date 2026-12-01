import type { ChatChunk, ChatResponse, EmbeddingsResponse, Usage } from '@gw/shared';
import type { PreparedRequest } from '@gw/providers';

/**
 * Response allow-list: rebuild every outgoing object from known fields only, with OUR call id and model id.
 * Provider fingerprints (system_fingerprint, service_tier, provider names, upstream ids, cache details...) cannot
 * pass through because nothing is copied wholesale.
 */
export function scrubChatResponse(r: ChatResponse, ids: { callId: string; model: string; created: number }): ChatResponse {
  return {
    id: `chatcmpl-${ids.callId}`,
    object: 'chat.completion',
    created: ids.created,
    model: ids.model,
    choices: r.choices.map((c) => ({
      index: c.index,
      message: {
        role: 'assistant',
        content: c.message.content,
        ...(c.message.tool_calls?.length
          ? { tool_calls: c.message.tool_calls.map((t) => ({ id: t.id, type: 'function' as const, function: { name: t.function.name, arguments: t.function.arguments } })) }
          : {}),
        ...(c.message.refusal ? { refusal: c.message.refusal } : {}),
      },
      finish_reason: c.finish_reason,
    })),
    usage: cleanUsage(r.usage),
  };
}

export function cleanUsage(u: Usage): Usage {
  return { prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, total_tokens: u.prompt_tokens + u.completion_tokens };
}

/** Rewrites a stream chunk. Usage is removed here; the gateway emits its own final usage chunk if asked. */
export function scrubChunk(c: ChatChunk, ids: { callId: string; model: string; created: number }): ChatChunk | null {
  const choices = c.choices
    .map((ch) => {
      const d: ChatChunk['choices'][number]['delta'] = {};
      if (ch.delta.role) d.role = 'assistant';
      if (ch.delta.content) d.content = ch.delta.content;
      if (ch.delta.refusal) d.refusal = ch.delta.refusal;
      if (ch.delta.tool_calls?.length) {
        d.tool_calls = ch.delta.tool_calls.map((t) => ({
          index: t.index,
          ...(t.id ? { id: t.id, type: 'function' as const } : {}),
          ...(t.function ? { function: { ...(t.function.name !== undefined ? { name: t.function.name } : {}), ...(t.function.arguments !== undefined ? { arguments: t.function.arguments } : {}) } } : {}),
        }));
      }
      return { index: ch.index, delta: d, finish_reason: ch.finish_reason };
    })
    .filter((ch) => Object.keys(ch.delta).length > 0 || ch.finish_reason !== null);
  if (!choices.length) return null;
  return { id: `chatcmpl-${ids.callId}`, object: 'chat.completion.chunk', created: ids.created, model: ids.model, choices };
}

export function scrubEmbeddings(r: EmbeddingsResponse, model: string): EmbeddingsResponse {
  return {
    object: 'list',
    model,
    data: r.data.map((d) => ({ object: 'embedding', index: d.index, embedding: d.embedding })),
    usage: { prompt_tokens: r.usage.prompt_tokens, total_tokens: r.usage.prompt_tokens },
  };
}

const SECRET_HEADERS = /^(authorization|x-api-key|x-goog-api-key|api-key)$/i;

/** Public preview of the exact upstream request, with the pooled credential masked. */
export function previewOf(p: PreparedRequest, meta: { provider: string; droppedFields: string[]; redacted: boolean }) {
  const u = new URL(p.url);
  return {
    provider: meta.provider,
    method: p.method,
    url: `${u.origin}${u.pathname}${u.search}`,
    headers: Object.fromEntries(Object.entries(p.headers).map(([k, v]) => [k, SECRET_HEADERS.test(k) ? '[pooled platform key]' : v])),
    body: p.body,
    dropped_fields: meta.droppedFields,
    pii_redaction: meta.redacted,
    guarantees: [
      'No inbound header (IP, User-Agent, cookies, X-Forwarded-For, Authorization) is forwarded.',
      'The request is sent with a pooled platform key; your account and API key are not identifiable upstream.',
      'Only the fields shown in body are sent.',
    ],
  };
}
