import type { ChatChunk, ChatMessage, ChatRequest, ChatResponse, FinishReason, ToolCall, Usage } from '@gw/shared';
import { parseSse, send } from './http.ts';
import { now, ProviderError, type PreparedRequest, type ProviderAdapter, type UpstreamTarget } from './types.ts';

type Part =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

const DATA_URL = /^data:([\w/+.-]+);base64,([A-Za-z0-9+/=]+)$/;
const textOf = (c: string | Array<{ type: 'text'; text: string }>) => (typeof c === 'string' ? c : c.map((p) => p.text).join('\n'));

function parseArgs(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v };
  } catch {
    throw new ProviderError(400, 'tool_calls[].function.arguments must be valid JSON', false);
  }
}

/** OpenAI chat -> Gemini generateContent body. */
export function toGemini(req: ChatRequest): Record<string, unknown> {
  const system: string[] = [];
  const contents: Array<{ role: 'user' | 'model'; parts: Part[] }> = [];
  const toolNames = new Map<string, string>(); // tool_call_id -> function name
  const push = (role: 'user' | 'model', parts: Part[]) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const m of req.messages as ChatMessage[]) {
    if (m.role === 'system' || m.role === 'developer') system.push(textOf(m.content));
    else if (m.role === 'user') {
      if (typeof m.content === 'string') push('user', [{ text: m.content }]);
      else
        push(
          'user',
          m.content.map((p) => {
            if (p.type === 'text') return { text: p.text };
            const d = DATA_URL.exec(p.image_url.url);
            if (!d) throw new ProviderError(400, 'This model only accepts images as base64 data: URLs', false);
            return { inlineData: { mimeType: d[1]!, data: d[2]! } };
          }),
        );
    } else if (m.role === 'assistant') {
      const parts: Part[] = [];
      const t = m.content == null ? '' : textOf(m.content);
      if (t) parts.push({ text: t });
      for (const tc of m.tool_calls ?? []) {
        toolNames.set(tc.id, tc.function.name);
        parts.push({ functionCall: { name: tc.function.name, args: parseArgs(tc.function.arguments) } });
      }
      if (parts.length) push('model', parts);
    } else {
      const name = toolNames.get(m.tool_call_id);
      if (!name) throw new ProviderError(400, 'tool message references an unknown tool_call_id', false);
      push('user', [{ functionResponse: { name, response: { content: textOf(m.content) } } }]);
    }
  }
  const generationConfig: Record<string, unknown> = { maxOutputTokens: req.max_tokens, candidateCount: 1 };
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
  if (req.top_p !== undefined) generationConfig.topP = req.top_p;
  if (req.seed !== undefined) generationConfig.seed = req.seed;
  if (req.stop) generationConfig.stopSequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  if (req.response_format?.type === 'json_object') generationConfig.responseMimeType = 'application/json';
  if (req.response_format?.type === 'json_schema') {
    generationConfig.responseMimeType = 'application/json';
    if (req.response_format.json_schema.schema) generationConfig.responseJsonSchema = req.response_format.json_schema.schema;
  }
  const body: Record<string, unknown> = { contents, generationConfig };
  if (system.length) body.systemInstruction = { parts: [{ text: system.join('\n\n') }] };
  if (req.tools?.length) {
    body.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.function.name, description: t.function.description ?? '', parameters: t.function.parameters ?? { type: 'object', properties: {} } })) }];
    const tc = req.tool_choice;
    body.toolConfig = {
      functionCallingConfig:
        tc === 'none' ? { mode: 'NONE' } : tc === 'required' ? { mode: 'ANY' } : typeof tc === 'object' ? { mode: 'ANY', allowedFunctionNames: [tc.function.name] } : { mode: 'AUTO' },
    };
  }
  return body;
}

const FINISH: Record<string, FinishReason> = { STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', RECITATION: 'content_filter', BLOCKLIST: 'content_filter', PROHIBITED_CONTENT: 'content_filter', SPII: 'content_filter' };

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean; functionCall?: { name?: string; args?: unknown } }> }; finishReason?: string }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; toolUsePromptTokenCount?: number };
  promptFeedback?: { blockReason?: string };
}

function usageOf(r: GeminiResponse): Usage | undefined {
  const u = r.usageMetadata;
  if (!u) return undefined;
  const p = (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0);
  const c = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0); // thinking tokens are billed as output
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

export class GoogleAdapter implements ProviderAdapter {
  prepareChat(req: ChatRequest, t: UpstreamTarget): PreparedRequest {
    const base = t.baseUrl.replace(/\/$/, '');
    const model = encodeURIComponent(t.upstreamModel);
    return {
      method: 'POST',
      url: req.stream ? `${base}/models/${model}:streamGenerateContent?alt=sse` : `${base}/models/${model}:generateContent`,
      headers: { 'content-type': 'application/json', ...(t.apiKey ? { 'x-goog-api-key': t.apiKey } : {}) },
      body: toGemini(req),
    };
  }

  async chat(req: ChatRequest, t: UpstreamTarget, signal: AbortSignal): Promise<ChatResponse> {
    const res = await send(this.prepareChat({ ...req, stream: false }, t), signal);
    const r = (await res.json()) as GeminiResponse;
    const cand = r.candidates?.[0];
    let text = '';
    const toolCalls: ToolCall[] = [];
    for (const p of cand?.content?.parts ?? []) {
      if (p.thought) continue;
      if (typeof p.text === 'string') text += p.text;
      if (p.functionCall?.name) toolCalls.push({ id: `call_${toolCalls.length}`, type: 'function', function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) } });
    }
    const usage = usageOf(r);
    if (!usage) throw new ProviderError(502, 'Upstream response is missing usage', false);
    const finish: FinishReason = toolCalls.length ? 'tool_calls' : r.promptFeedback?.blockReason ? 'content_filter' : (FINISH[cand?.finishReason ?? ''] ?? 'stop');
    return {
      id: '',
      object: 'chat.completion',
      created: now(),
      model: t.upstreamModel,
      choices: [{ index: 0, message: { role: 'assistant', content: text || (toolCalls.length ? null : ''), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }],
      usage,
    };
  }

  async chatStream(req: ChatRequest, t: UpstreamTarget, signal: AbortSignal): Promise<AsyncIterable<ChatChunk>> {
    const res = await send(this.prepareChat({ ...req, stream: true }, t), signal);
    const model = t.upstreamModel;
    return (async function* () {
      const mk = (delta: ChatChunk['choices'][number]['delta'], finish: FinishReason = null): ChatChunk => ({ id: '', object: 'chat.completion.chunk', created: now(), model, choices: [{ index: 0, delta, finish_reason: finish }] });
      yield mk({ role: 'assistant' });
      let usage: Usage | undefined;
      let finish: FinishReason = null;
      let tools = 0;
      for await (const ev of parseSse(res.body)) {
        let r: GeminiResponse;
        try {
          r = JSON.parse(ev.data);
        } catch {
          throw new ProviderError(502, 'Upstream sent an invalid stream event', false);
        }
        const cand = r.candidates?.[0];
        for (const p of cand?.content?.parts ?? []) {
          if (p.thought) continue;
          if (typeof p.text === 'string' && p.text) yield mk({ content: p.text });
          if (p.functionCall?.name) {
            yield mk({ tool_calls: [{ index: tools, id: `call_${tools}`, type: 'function', function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) } }] });
            tools++;
          }
        }
        if (cand?.finishReason) finish = tools ? 'tool_calls' : (FINISH[cand.finishReason] ?? 'stop');
        usage = usageOf(r) ?? usage;
      }
      const last = mk({}, finish ?? 'stop');
      if (usage) last.usage = usage;
      yield last;
    })();
  }
}
