/**
 * Money is ALWAYS integer micro-USD (1 USD = 1_000_000 micro). Never a float.
 * `number` is accepted only as an explicit safe integer; decimal strings are parsed exactly.
 */
export type MicroUsd = bigint;

export const MICRO_PER_USD = 1_000_000n;
/** Matches NUMERIC(38,0). */
export const MAX_MICRO = 10n ** 38n - 1n;

export class MoneyError extends Error {
  override name = 'MoneyError';
}

export function micro(v: bigint | number | string): MicroUsd {
  let out: bigint;
  if (typeof v === 'bigint') out = v;
  else if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new MoneyError(`not a safe integer: ${v}`);
    out = BigInt(v);
  } else {
    if (!/^-?\d+$/.test(v)) throw new MoneyError(`not an integer string: ${JSON.stringify(v)}`);
    out = BigInt(v);
  }
  if (out > MAX_MICRO || out < -MAX_MICRO) throw new MoneyError('out of NUMERIC(38,0) range');
  return out;
}

/** "12.345678" USD -> 12345678n micro. Rejects more than 6 decimals (no silent rounding). */
export function usdToMicro(usd: string): MicroUsd {
  const m = /^(-)?(\d+)(?:\.(\d{1,6}))?$/.exec(usd.trim());
  if (!m) throw new MoneyError(`invalid USD amount: ${JSON.stringify(usd)}`);
  const [, neg, whole, frac = ''] = m;
  const v = BigInt(whole!) * MICRO_PER_USD + BigInt(frac.padEnd(6, '0'));
  return micro(neg ? -v : v);
}

export function microToUsd(v: MicroUsd): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / MICRO_PER_USD;
  const frac = (a % MICRO_PER_USD).toString().padStart(6, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/**
 * Convert a raw token amount (e.g. 6- or 18-decimals) to micro-USD at a price given in micro-USD per 1 whole token.
 * Rounds DOWN (in the platform's disfavour never; in the user's disfavour by < 1 micro).
 */
export function rawToMicro(amountRaw: bigint, decimals: number, priceMicroPerToken: bigint): MicroUsd {
  if (amountRaw < 0n) throw new MoneyError('negative raw amount');
  return micro((amountRaw * priceMicroPerToken) / 10n ** BigInt(decimals));
}

/** JSON-safe serialization of bigint money. */
export function moneyJson(v: MicroUsd): string {
  return v.toString();
}

export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
export function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
