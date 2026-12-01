import { AppError, type ChatMessage, type ChatRequest, type EmbeddingsRequest } from '@gw/shared';
import type { ModelInfo, Price } from './catalog.ts';
import { familyTokens, type Family } from './tokenizer.ts';

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Integer micro-USD cost. Rounds UP per component so we never under-bill by rounding. */
export function costMicro(price: Pick<Price, 'inPer1m' | 'outPer1m' | 'unitPrice'>, tokIn: number, tokOut: number, units = 0): bigint {
  return (
    ceilDiv(BigInt(tokIn) * price.inPer1m, 1_000_000n) +
    ceilDiv(BigInt(tokOut) * price.outPer1m, 1_000_000n) +
    BigInt(units) * price.unitPrice
  );
}

const PER_MESSAGE_OVERHEAD = 4;
const PRIMING = 3;
const PER_TOOL_OVERHEAD = 10;

function messageTokens(family: Family, m: ChatMessage, imageTokens: number): { tokens: number; images: number } {
  let tokens = PER_MESSAGE_OVERHEAD;
  let images = 0;
  const c = 'content' in m ? m.content : null;
  if (typeof c === 'string') tokens += familyTokens(family, c);
  else if (Array.isArray(c)) {
    for (const p of c) {
      if (p.type === 'text') tokens += familyTokens(family, p.text);
      else {
        images++;
        tokens += imageTokens;
      }
    }
  }
  if (m.role === 'assistant' && m.tool_calls) tokens += familyTokens(family, JSON.stringify(m.tool_calls));
  if (m.role === 'tool') tokens += familyTokens(family, m.tool_call_id);
  return { tokens, images };
}

/** Upper-bound input tokens for a chat request (before the per-model margin). */
export function chatInputTokens(req: ChatRequest, model: Pick<ModelInfo, 'family' | 'imageTokens'>): { tokens: number; images: number } {
  let tokens = PRIMING;
  let images = 0;
  for (const m of req.messages) {
    const r = messageTokens(model.family, m, model.imageTokens);
    tokens += r.tokens;
    images += r.images;
  }
  if (req.tools?.length) tokens += familyTokens(model.family, JSON.stringify(req.tools)) + PER_TOOL_OVERHEAD * req.tools.length;
  if (req.response_format?.type === 'json_schema') tokens += familyTokens(model.family, JSON.stringify(req.response_format.json_schema));
  return { tokens, images };
}

export interface ChatEstimate {
  /** Conservative input count without margin. */
  inputTokens: number;
  /** Input count including the auto-tuned safety margin (what the hold is computed on). */
  inputWithMargin: number;
  /** Output budget actually sent upstream as max_tokens (a hard provider-enforced ceiling). */
  maxOutput: number;
  images: number;
  holdMicro: bigint;
}

const contextError = (msg: string) =>
  new AppError({ status: 400, type: 'invalid_request_error', message: msg, code: 'context_length_exceeded', param: 'messages' });

/**
 * Worst-case cost for a chat call. The output budget is always sent upstream as `max_tokens`, so the provider
 * cannot generate beyond what was held; only input-count drift can exceed the hold (covered by the margin).
 */
export function estimateChat(req: ChatRequest, model: ModelInfo, marginBps: number, opts: { maxOutputCap?: number } = {}): ChatEstimate {
  const { tokens, images } = chatInputTokens(req, model);
  const inputWithMargin = Math.ceil((tokens * (10_000 + marginBps)) / 10_000);
  const requested = req.max_completion_tokens ?? req.max_tokens;
  let maxOutput = Math.min(requested ?? model.maxOutput, model.maxOutput, opts.maxOutputCap ?? Number.MAX_SAFE_INTEGER);
  const room = model.context - inputWithMargin;
  if (room <= 0) throw contextError(`This model's context is ${model.context} tokens; the request needs about ${inputWithMargin}.`);
  if (maxOutput > room) {
    if (requested !== undefined && requested > room) {
      throw contextError(`max_tokens (${requested}) plus the prompt (~${inputWithMargin}) exceeds the model's ${model.context}-token context.`);
    }
    maxOutput = room;
  }
  return { inputTokens: tokens, inputWithMargin, maxOutput, images, holdMicro: costMicro(model.price, inputWithMargin, maxOutput) };
}

export function estimateEmbeddings(req: EmbeddingsRequest, model: ModelInfo, marginBps: number): { inputTokens: number; inputWithMargin: number; holdMicro: bigint } {
  const inputs = Array.isArray(req.input) ? req.input : [req.input];
  const tokens = inputs.reduce((s, t) => s + familyTokens(model.family, t), 0);
  if (tokens > model.context * inputs.length) throw contextError('embedding input too long');
  const inputWithMargin = Math.ceil((tokens * (10_000 + marginBps)) / 10_000);
  return { inputTokens: tokens, inputWithMargin, holdMicro: costMicro(model.price, inputWithMargin, 0) };
}
