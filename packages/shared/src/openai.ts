import { z } from 'zod';

/**
 * OpenAI-compatible wire types. These zod schemas ARE the privacy allow-list for inbound requests:
 * zod objects strip unknown keys, so fields such as `user`, `store`, `metadata`, `service_tier` or any
 * provider-specific extras never reach an upstream provider.
 */
const MAX_URL = 20 * 1024 * 1024; // data: URLs can carry images

export const textPart = z.object({ type: z.literal('text'), text: z.string() });
export const imagePart = z.object({
  type: z.literal('image_url'),
  image_url: z.object({ url: z.string().max(MAX_URL), detail: z.enum(['auto', 'low', 'high']).optional() }),
});
export const contentPart = z.discriminatedUnion('type', [textPart, imagePart]);

export const toolCall = z.object({
  id: z.string().max(256),
  type: z.literal('function'),
  function: z.object({ name: z.string().max(128), arguments: z.string() }),
});

const textOnly = z.union([z.string(), z.array(textPart)]);

export const chatMessage = z.discriminatedUnion('role', [
  z.object({ role: z.literal('system'), content: textOnly }),
  z.object({ role: z.literal('developer'), content: textOnly }),
  z.object({ role: z.literal('user'), content: z.union([z.string(), z.array(contentPart)]) }),
  z.object({
    role: z.literal('assistant'),
    content: z.union([z.string(), z.array(textPart)]).nullable().optional(),
    tool_calls: z.array(toolCall).max(128).optional(),
  }),
  z.object({ role: z.literal('tool'), content: textOnly, tool_call_id: z.string().max(256) }),
]);

export const toolDef = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    description: z.string().max(8192).optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().optional(),
  }),
});

export const toolChoice = z.union([
  z.enum(['auto', 'none', 'required']),
  z.object({ type: z.literal('function'), function: z.object({ name: z.string() }) }),
]);

export const responseFormat = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('json_object') }),
  z.object({
    type: z.literal('json_schema'),
    json_schema: z.object({
      name: z.string().max(64),
      description: z.string().optional(),
      schema: z.record(z.string(), z.unknown()).optional(),
      strict: z.boolean().optional(),
    }),
  }),
]);

export const chatRequest = z.object({
  model: z.string().min(1).max(128),
  messages: z.array(chatMessage).min(1).max(2048),
  max_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  stop: z.union([z.string(), z.array(z.string()).max(4)]).optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
  seed: z.number().int().optional(),
  /** Only n=1 is supported (the hold is computed for one choice). */
  n: z.literal(1).optional(),
  tools: z.array(toolDef).max(128).optional(),
  tool_choice: toolChoice.optional(),
  parallel_tool_calls: z.boolean().optional(),
  response_format: responseFormat.optional(),
  stream: z.boolean().optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
});

export type ChatRequest = z.infer<typeof chatRequest>;
export type ChatMessage = z.infer<typeof chatMessage>;
export type ContentPart = z.infer<typeof contentPart>;
export type ToolCall = z.infer<typeof toolCall>;

export const embeddingsRequest = z.object({
  model: z.string().min(1).max(128),
  input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(2048)]),
  encoding_format: z.enum(['float', 'base64']).optional(),
  dimensions: z.number().int().positive().max(65536).optional(),
  /** asymmetric retrieval models (e.g. NVIDIA embedders) embed queries and documents differently */
  input_type: z.enum(['query', 'passage']).optional(),
});
export type EmbeddingsRequest = z.infer<typeof embeddingsRequest>;

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;

export interface ChatResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: { role: 'assistant'; content: string | null; tool_calls?: ToolCall[]; refusal?: string | null };
    finish_reason: FinishReason;
  }>;
  usage: Usage;
}

export interface ChunkToolCallDelta {
  index: number;
  id?: string;
  type?: 'function';
  function?: { name?: string; arguments?: string };
}

export interface ChatChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: { role?: 'assistant'; content?: string; tool_calls?: ChunkToolCallDelta[]; refusal?: string };
    finish_reason: FinishReason;
  }>;
  usage?: Usage | null;
}

export interface EmbeddingsResponse {
  object: 'list';
  model: string;
  data: Array<{ object: 'embedding'; index: number; embedding: number[] | string }>;
  usage: { prompt_tokens: number; total_tokens: number };
}

/** Top-level keys a client sent that the allow-list removed (shown in the outgoing preview). */
export function droppedKeys(raw: unknown, schema: z.ZodObject): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const allowed = new Set(Object.keys(schema.shape));
  return Object.keys(raw).filter((k) => !allowed.has(k));
}
