import { countTokens } from 'gpt-tokenizer';

/**
 * Token counting per model family.
 *  - openai / generic: exact o200k_base BPE (the tokenizer current OpenAI-family models use).
 *  - anthropic / google: no official offline tokenizer exists, so we count with o200k_base and apply a
 *    conservative family multiplier. The per-model auto-tuned margin (estimator_margins) absorbs drift,
 *    and any remaining overage is booked as a platform loss, never charged above the hold.
 */
export type Family = 'openai' | 'anthropic' | 'google' | 'generic';

export const FAMILY_MULTIPLIER: Record<Family, number> = {
  openai: 1.0,
  generic: 1.1,
  google: 1.15,
  anthropic: 1.35,
};

export function asFamily(f: string): Family {
  return f === 'openai' || f === 'anthropic' || f === 'google' ? f : 'generic';
}

/** Raw o200k token count (used for delivered-output accounting: never inflated against the user). */
export function rawTokens(text: string): number {
  return text ? countTokens(text) : 0;
}

/** Conservative (estimate-side) count for a family. */
export function familyTokens(family: Family, text: string): number {
  return Math.ceil(rawTokens(text) * FAMILY_MULTIPLIER[family]);
}
