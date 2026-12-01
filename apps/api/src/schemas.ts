import { z } from 'zod';

/** Response shapes (documentation + contract tests). Money is a decimal USD string with 6 decimals. */
export const Usd = z.string().regex(/^-?\d+\.\d{6}$/).describe('USD amount, 6 decimals');
const ts = z.union([z.string(), z.date()]).describe('ISO-8601 timestamp');
const page = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item), next_before: z.string().nullable() });

export const Ok = z.object({ ok: z.literal(true) });

export const Me = z.object({
  id: z.uuid(),
  address: z.string(),
  status: z.string(),
  tier: z.string(),
  chain_id: z.number().int(),
  created_at: ts,
  balance: z.object({ available_usd: Usd, held_usd: Usd }),
});

export const Key = z.object({
  id: z.uuid(),
  name: z.string(),
  prefix: z.string(),
  cap_usd: Usd.nullable(),
  spent_usd: Usd.nullable(),
  reserved_usd: Usd.nullable(),
  rpm_limit: z.number().int().nullable(),
  tpm_limit: z.number().int().nullable(),
  expires_at: ts.nullable(),
  allowed_models: z.array(z.string()).nullable(),
  allowed_ips_cidr: z.array(z.string()).nullable(),
  pii_redaction: z.boolean(),
  revoked_at: ts.nullable(),
  last_used_at: ts.nullable(),
  rotated_from: z.uuid().nullable(),
  created_at: ts,
});
export const KeyCreated = Key.extend({ key: z.string().describe('Shown once'), notice: z.string() });
export const KeyList = z.object({ data: z.array(Key) });

export const Sessions = z.object({
  data: z.array(z.object({ id: z.uuid(), device: z.string(), chain_id: z.number().int(), created_at: ts, last_seen_at: ts, current: z.boolean(), same_network: z.boolean() })),
});

export const Usage = z.object({
  from: ts,
  to: ts,
  group_by: z.array(z.enum(['day', 'model', 'key'])),
  data: z.array(z.object({ day: z.string().optional(), model: z.string().optional(), key_id: z.string().nullable().optional(), calls: z.number().int(), input_tokens: z.number().int(), output_tokens: z.number().int(), units: z.number().int(), cost_usd: Usd })),
  total_usd: Usd,
});

export const Activity = page(z.object({ id: z.uuid(), type: z.string(), amount_usd: Usd, at: ts, details: z.record(z.string(), z.unknown()) }));

export const Staking = z.object({
  positions: z.array(z.object({ chain_id: z.number().int(), position_id: z.string(), amount_raw: z.string(), tier: z.number().int(), weight_raw: z.string(), state: z.string(), since_block: z.string() })),
  active_weight_raw: z.string(),
  share_of_active_weight_bps: z.number().int(),
  recent_epochs: z.array(z.object({ epoch: z.string(), twab_weight_raw: z.string(), share_bps: z.number().int(), credit_usd: Usd })),
  projected_hourly_credit_usd: Usd.describe('Estimate: recent average pool x current share; eligibility thresholds still apply'),
});

export const Rewards = page(z.object({ epoch: z.string(), amount_usd: Usd, claimed: z.boolean(), auto_claim_submitted: z.boolean(), epoch_status: z.string(), chain_id: z.number().int(), merkle_root: z.string().nullable() }));

export const Claim = z.object({
  chain_id: z.number().int(),
  contract: z.string(),
  account: z.string(),
  epoch: z.string(),
  amount_micro_usd: z.string(),
  proof: z.array(z.string()),
  calldata: z.string().describe('ABI-encoded MerkleCreditDistributor.claim(...) for the wallet to send'),
});

export const PromoRedeemed = z.object({ credited_usd: Usd });

export const Deposits = page(
  z.object({ ref: z.string(), chain_id: z.number().int(), tx_hash: z.string(), token: z.string(), amount_raw: z.string(), decimals: z.number().int(), usd: Usd.nullable(), status: z.string(), note: z.string().nullable(), created_at: ts, credited_at: ts.nullable() }),
);
export const DepositAddresses = z.object({ data: z.array(z.object({ chain_id: z.number().int(), address: z.string(), accepted_tokens: z.array(z.object({ symbol: z.string(), address: z.string(), decimals: z.number().int() })) })) });

export const Webhook = z.object({ id: z.uuid(), url: z.string(), events: z.array(z.string()), enabled: z.boolean(), disabled_reason: z.string().nullable(), created_at: ts });

export const ReceiptProof = z.object({
  call_id: z.string(),
  epoch: z.string(),
  status: z.enum(['built', 'committed']),
  chain_id: z.number().int(),
  contract: z.string(),
  root: z.string(),
  tx_hash: z.string().nullable(),
  receipt: z.object({ call_id: z.string(), account_hmac: z.string(), model: z.string(), cost_micro_usd: z.string(), ts: z.string() }),
  proof: z.array(z.string()),
});

export const Status = z.record(z.string(), z.unknown()).describe('See /api/status: build, contracts, services, models, providers, retention, pause switches');
