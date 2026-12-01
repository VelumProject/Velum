import { z } from 'zod';
import { usdToMicro } from '@gw/shared';

export interface SplitBps {
  provider: number;
  treasury: number;
  buyback: number;
  holder: number;
}

export interface EconomyConfig {
  /** The ONE chain that receives holder-credit roots and billing commitments. */
  homeChainId: number;
  split: SplitBps;
  /** Wait this long after an epoch ends before closing it (covers late-committing settles). */
  graceMs: number;
  holder: {
    /** Upper bound of one hourly pool (micro-USD); the rest stays in holder_pool for later epochs. */
    maxPoolUsdMicro: bigint;
    /** Minimum time-weighted (x multiplier) stake over the hour, raw token units. */
    minWeightRaw: bigint;
    /** Optional minimum in micro-USD (priced via TWAP + off-chain). 0 = off. */
    minWeightUsdMicro: bigint;
    /** Rewards up to this amount are claimed by the keeper's gasless relayer. */
    autoClaimMaxUsdMicro: bigint;
    relayBatch: number;
  };
  buyback: {
    thresholdUsdMicro: bigint;
    maxPerRunUsdMicro: bigint;
    /** Must be <= the burner's on-chain maxDeviationBps or the burner rejects the swap. */
    slippageBps: number;
  };
  /** What happens to platform tokens received as payment: burned (via the burner) or kept by the treasury. */
  tokenPaymentRoute: 'burn' | 'treasury';
}

const usd = z.string().regex(/^\d+(\.\d{1,6})?$/).transform((s) => usdToMicro(s));
const bpsN = z.number().int().min(0).max(10_000);

/** "provider:4000,treasury:3000,buyback:1500,holder:1500" -> must sum to 10000. */
export const splitBpsEnv = z
  .string()
  .transform((s, ctx) => {
    const out: Record<string, number> = {};
    for (const part of s.split(',')) {
      const [k, v] = part.split(':').map((x) => x.trim());
      if (!k || v === undefined || !/^\d+$/.test(v)) {
        ctx.addIssue({ code: 'custom', message: `bad split entry "${part}"` });
        return z.NEVER;
      }
      out[k] = Number(v);
    }
    return out;
  })
  .pipe(z.object({ provider: bpsN, treasury: bpsN, buyback: bpsN, holder: bpsN }).strict())
  .refine((b) => b.provider + b.treasury + b.buyback + b.holder === 10_000, 'split bps must sum to 10000');

export const economyEnv = z.object({
  ECONOMY_HOME_CHAIN_ID: z.coerce.number().int().positive(),
  REVENUE_SPLIT_BPS: splitBpsEnv.prefault('provider:5000,treasury:2500,buyback:1250,holder:1250'),
  EPOCH_GRACE_MS: z.coerce.number().int().min(0).default(120_000),
  HOLDER_POOL_MAX_USD: usd.prefault('1000'),
  HOLDER_MIN_WEIGHT_TOKENS: z.string().regex(/^\d+$/).default('100'),
  HOLDER_MIN_WEIGHT_USD: usd.prefault('0'),
  HOLDER_AUTO_CLAIM_MAX_USD: usd.prefault('1'),
  BUYBACK_THRESHOLD_USD: usd.prefault('100'),
  BUYBACK_MAX_PER_RUN_USD: usd.prefault('5000'),
  BUYBACK_SLIPPAGE_BPS: z.coerce.number().int().min(1).max(2_000).default(100),
  TOKEN_PAYMENT_ROUTE: z.enum(['burn', 'treasury']).default('burn'),
});

export function economyConfigFromEnv(e: z.infer<typeof economyEnv>, tokenDecimals = 18): EconomyConfig {
  return {
    homeChainId: e.ECONOMY_HOME_CHAIN_ID,
    split: e.REVENUE_SPLIT_BPS,
    graceMs: e.EPOCH_GRACE_MS,
    holder: {
      maxPoolUsdMicro: e.HOLDER_POOL_MAX_USD,
      minWeightRaw: BigInt(e.HOLDER_MIN_WEIGHT_TOKENS) * 10n ** BigInt(tokenDecimals),
      minWeightUsdMicro: e.HOLDER_MIN_WEIGHT_USD,
      autoClaimMaxUsdMicro: e.HOLDER_AUTO_CLAIM_MAX_USD,
      relayBatch: 50,
    },
    buyback: { thresholdUsdMicro: e.BUYBACK_THRESHOLD_USD, maxPerRunUsdMicro: e.BUYBACK_MAX_PER_RUN_USD, slippageBps: e.BUYBACK_SLIPPAGE_BPS },
    tokenPaymentRoute: e.TOKEN_PAYMENT_ROUTE,
  };
}

// ---------------------------------------------------------------- epochs

export const HOUR = 3_600n;
export const DAY = 86_400n;

/** Epoch k covers unix seconds [k*len, (k+1)*len). */
export const epochOf = (unixSec: bigint, len: bigint) => unixSec / len;
export const windowOf = (epoch: bigint, len: bigint) => ({ start: epoch * len, end: (epoch + 1n) * len });
export const unixNow = (now: Date) => BigInt(Math.floor(now.getTime() / 1000));
export const toDate = (unixSec: bigint) => new Date(Number(unixSec) * 1000);
