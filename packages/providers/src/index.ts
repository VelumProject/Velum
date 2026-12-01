import { AnthropicAdapter } from './anthropic.ts';
import { GoogleAdapter } from './google.ts';
import { OpenAiCompatAdapter } from './openai-compat.ts';
import { AsyncMediaAdapter, type MediaAdapter } from './media.ts';
import type { ProviderAdapter, ProviderKind } from './types.ts';

export * from './media.ts';
export * from './attestation.ts';

export * from './types.ts';
export * from './http.ts';
export { OpenAiCompatAdapter } from './openai-compat.ts';
export { AnthropicAdapter, toAnthropic } from './anthropic.ts';
export { GoogleAdapter, toGemini } from './google.ts';

export class AdapterRegistry {
  readonly #byKind: Partial<Record<ProviderKind, ProviderAdapter>>;
  readonly #media: Partial<Record<ProviderKind, MediaAdapter>>;
  constructor(overrides: Partial<Record<ProviderKind, ProviderAdapter>> = {}, mediaOverrides: Partial<Record<ProviderKind, MediaAdapter>> = {}) {
    const compat = new OpenAiCompatAdapter();
    // TEE hosts for open-weight models speak the OpenAI wire format; the gateway only routes to them after a
    // fresh, verified attestation (see AttestationService).
    this.#byKind = { openai_compat: compat, mock: compat, tee: compat, anthropic: new AnthropicAdapter(), google: new GoogleAdapter(), ...overrides };
    const media = new AsyncMediaAdapter();
    this.#media = { media_async: media, mock: media, ...mediaOverrides };
  }
  get(kind: ProviderKind): ProviderAdapter | undefined {
    return this.#byKind[kind];
  }
  media(kind: ProviderKind): MediaAdapter | undefined {
    return this.#media[kind];
  }
}

/**
 * Pooled platform keys per provider id, from env PROVIDER_KEYS='{"anthropic":["k1","k2"],"openai":["k3"]}'.
 * Round-robin; keys are never logged or returned by any API.
 */
export class KeyPool {
  readonly #keys: Map<string, string[]>;
  readonly #next = new Map<string, number>();
  constructor(json: string | undefined) {
    const parsed = json ? (JSON.parse(json) as Record<string, unknown>) : {};
    this.#keys = new Map(
      Object.entries(parsed).map(([k, v]) => {
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x)) throw new Error(`PROVIDER_KEYS.${k} must be a non-empty string array`);
        return [k, v as string[]];
      }),
    );
  }
  get(providerId: string): string | undefined {
    const list = this.#keys.get(providerId);
    if (!list?.length) return undefined;
    const i = this.#next.get(providerId) ?? 0;
    this.#next.set(providerId, (i + 1) % list.length);
    return list[i];
  }
  has(providerId: string): boolean {
    return (this.#keys.get(providerId)?.length ?? 0) > 0;
  }
}
