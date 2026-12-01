import type { ChatChunk, ChatRequest, ChatResponse, EmbeddingsRequest, EmbeddingsResponse } from '@gw/shared';

export type ProviderKind = 'openai_compat' | 'anthropic' | 'google' | 'media_async' | 'tee' | 'mock';

/** Where one attempt goes. `apiKey` is a pooled platform key, never a user credential. */
export interface UpstreamTarget {
  providerId: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string | undefined;
  upstreamModel: string;
}

/** Exactly what would go on the wire (used by the public outgoing-request preview). */
export interface PreparedRequest {
  method: 'POST';
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * Upstream failure. `retryable` failures (429, 5xx, timeouts, network) may fall back to another route
 * as long as nothing has been sent to the client yet.
 */
export class ProviderError extends Error {
  override name = 'ProviderError';
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number, message: string, retryable?: boolean) {
    super(message);
    this.status = status;
    this.retryable = retryable ?? (status === 0 || status === 408 || status === 409 || status === 429 || status >= 500);
  }
}

/**
 * Every adapter speaks the normalized OpenAI chat shape on both sides. The gateway then rewrites ids/model
 * names and strips anything not on the response allow-list.
 */
export interface ProviderAdapter {
  prepareChat(req: ChatRequest, t: UpstreamTarget): PreparedRequest;
  chat(req: ChatRequest, t: UpstreamTarget, signal: AbortSignal): Promise<ChatResponse>;
  /** Resolves once the upstream accepted the request (2xx); errors before that are "before first byte". */
  chatStream(req: ChatRequest, t: UpstreamTarget, signal: AbortSignal): Promise<AsyncIterable<ChatChunk>>;
  embeddings?(req: EmbeddingsRequest, t: UpstreamTarget, signal: AbortSignal): Promise<EmbeddingsResponse>;
}

export const now = () => Math.floor(Date.now() / 1000);

/** Pull a readable message out of an upstream error body without echoing provider internals. */
export function upstreamMessage(body: unknown, status: number): string {
  const msg =
    typeof body === 'object' && body !== null
      ? ((body as { error?: { message?: unknown } }).error?.message ?? (body as { message?: unknown }).message)
      : undefined;
  if (status >= 500 || status === 0) return 'Upstream provider unavailable';
  if (status === 429) return 'Upstream provider is rate limited';
  return typeof msg === 'string' ? msg.slice(0, 500) : `Upstream rejected the request (${status})`;
}
