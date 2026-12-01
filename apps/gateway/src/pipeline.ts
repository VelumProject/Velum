import type { FastifyReply } from 'fastify';
import { calls } from '@gw/db';
import { InsufficientFundsError } from '@gw/ledger';
import { costMicro, type ModelInfo } from '@gw/pricing';
import { ProviderError, type UpstreamTarget } from '@gw/providers';
import type { LimitCheck, RouteCandidate } from '@gw/router';
import { AppError, Errors, microToUsd } from '@gw/shared';
import type { GatewayDeps, Principal } from './deps.ts';

export const receiptHeaders = (brand: string) => {
  const slug = brand.replace(/[^A-Za-z0-9]/g, '') || 'Gateway';
  return { held: `X-${slug}-Held`, charged: `X-${slug}-Charged`, callId: `X-${slug}-Call-Id` };
};

/** Per key RPM/TPM, per account RPM and a global RPM, consumed atomically. Throws 429 with Retry-After. */
export async function enforceRateLimits(d: GatewayDeps, p: Principal, reply: FastifyReply, worstCaseTokens: number): Promise<void> {
  const MIN = 60_000;
  const checks: LimitCheck[] = [{ key: 'g:rpm', limit: d.limits.globalRpm, windowMs: MIN, cost: 1 }];
  let headerIdx = 0;
  if (p.kind === 'key') {
    checks.push({ key: `a:${p.key.accountId}:rpm`, limit: d.limits.accountRpm, windowMs: MIN, cost: 1 });
    headerIdx = 1;
    if (p.key.rpmLimit) {
      checks.push({ key: `k:${p.key.keyId}:rpm`, limit: p.key.rpmLimit, windowMs: MIN, cost: 1 });
      headerIdx = checks.length - 1;
    }
    if (p.key.tpmLimit) checks.push({ key: `k:${p.key.keyId}:tpm`, limit: p.key.tpmLimit, windowMs: MIN, cost: worstCaseTokens });
  }
  const r = await d.limiter.consume(checks);
  const hc = checks[headerIdx]!;
  void reply.header('x-ratelimit-limit-requests', hc.limit);
  void reply.header('x-ratelimit-remaining-requests', r.remaining[headerIdx]);
  void reply.header('x-ratelimit-reset-requests', `${Math.ceil(r.resetMs[headerIdx]! / 1000)}s`);
  if (!r.ok) {
    void reply.header('retry-after', Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
    const which = checks[r.failed!]!.key;
    const what = which.endsWith(':tpm') ? 'tokens per minute' : which.startsWith('g:') ? 'global capacity' : 'requests per minute';
    throw new AppError({ status: 429, type: 'rate_limit_error', message: `Rate limit reached (${what}). Retry later.`, code: 'rate_limited' });
  }
}

export interface CallCtx {
  callId: string;
  created: number;
  model: ModelInfo;
  principal: Principal;
  held: bigint;
  holdId: string | undefined;
  /** Raw (un-margined) input estimate: billed when the provider's usage is unknown (e.g. client disconnect). */
  inputEstimate: number;
}

/** Reserve the worst case on the account AND the key cap, atomically. */
export async function holdFor(d: GatewayDeps, p: Principal, callId: string, model: ModelInfo, amount: bigint): Promise<string | undefined> {
  // Anonymous tokens ARE the reservation: their value must cover the worst case up front.
  if (p.kind === 'anon' && amount > p.redemption.value) {
    throw Errors.insufficientFunds(`Insufficient anonymous credit: this request needs up to $${microToUsd(amount)}, the tokens sent are worth $${microToUsd(p.redemption.value)}.`);
  }
  if (p.kind !== 'key' || amount <= 0n) return undefined;
  try {
    const h = await d.keys.holdForKey(d.ledger, { key: p.key, amount, idemKey: `call:${callId}`, meta: { callId, model: model.id } });
    return h.holdId;
  } catch (e) {
    if (e instanceof InsufficientFundsError) throw Errors.insufficientFunds(`Insufficient balance: this request needs up to $${microToUsd(amount)} reserved.`);
    throw e;
  }
}

export function targetFor(d: GatewayDeps, r: RouteCandidate): UpstreamTarget | undefined {
  const apiKey = d.keyPool.get(r.providerId);
  // no pooled credential configured: skip route (TEE hosts are authenticated by attestation instead)
  if (!apiKey && r.kind !== 'mock' && r.kind !== 'tee') return undefined;
  return { providerId: r.providerId, kind: r.kind, baseUrl: r.baseUrl, apiKey, upstreamModel: r.upstreamModel };
}

/**
 * Route plan for a model. Sealed models only ever go to TEE routes whose attestation is fresh and verified;
 * if none qualifies the call is refused BEFORE any hold (fail closed, never silently downgraded).
 */
export async function planRoutes(d: GatewayDeps, model: ModelInfo, worst: { inputTokens: number; outputTokens: number }): Promise<RouteCandidate[]> {
  const routes = await d.router.plan(model.id, worst);
  if (!model.sealed) return routes;
  const ok: RouteCandidate[] = [];
  for (const r of routes.filter((x) => x.kind === 'tee')) {
    if (d.attestation && (await d.attestation.check({ providerId: r.providerId, baseUrl: r.baseUrl })).status === 'valid') ok.push(r);
  }
  if (!ok.length) {
    throw new AppError({ status: 503, type: 'service_unavailable', message: 'No sealed (TEE) host for this model has a valid, fresh attestation right now. The request was not sent anywhere and you were not charged.', code: 'attestation_unavailable' });
  }
  return ok;
}

/**
 * Try routes in order. Retryable failures (429/5xx/network) BEFORE the first byte fall through to the next
 * route; a non-retryable upstream 4xx is returned to the client. Nothing here has written to the client.
 */
export async function attempt<T>(d: GatewayDeps, routes: RouteCandidate[], signal: AbortSignal, fn: (r: RouteCandidate, t: UpstreamTarget) => Promise<T>): Promise<{ route: RouteCandidate; value: T }> {
  let last: unknown;
  for (const r of routes) {
    const t = targetFor(d, r);
    if (!t) continue;
    const t0 = performance.now();
    try {
      const value = await fn(r, t);
      const ms = performance.now() - t0;
      d.metrics.ttfb.observe({ provider: r.providerId }, ms / 1000);
      await d.router.report(r, true, ms);
      return { route: r, value };
    } catch (e) {
      if (signal.aborted) throw e;
      const ms = performance.now() - t0;
      if (e instanceof ProviderError && !e.retryable) {
        await d.router.report(r, true, ms); // the provider is healthy; the request was bad
        throw new AppError({ status: e.status >= 400 && e.status < 500 ? e.status : 400, type: 'invalid_request_error', message: e.message, code: 'upstream_rejected' });
      }
      await d.router.report(r, false, ms);
      d.metrics.fallbacks.inc({ provider: r.providerId });
      d.logger.warn({ provider: r.providerId, status: e instanceof ProviderError ? e.status : 0 }, 'upstream attempt failed');
      last = e;
    }
  }
  void last;
  throw new AppError({ status: 502, type: 'server_error', message: 'All upstream providers failed. You were not charged.', code: 'upstream_unavailable' });
}

export type CallStatus = 'ok' | 'client_aborted' | 'upstream_error' | 'failed_free';

export interface Receipt {
  call_id: string;
  model: string;
  status: CallStatus;
  input_tokens: number;
  output_tokens: number;
  held_usd: string;
  charged_usd: string;
  price_version: number;
  /** Anonymous calls: blind signatures over the client's change messages (unblind them client-side). */
  anon_change?: string[];
}

/**
 * Settle the actual cost (capture <= hold, release the rest, overage -> platform loss) and write the call
 * record, in ONE DB transaction. Trial calls book their cost as a promo expense.
 */
export async function settleCall(d: GatewayDeps, c: CallCtx, route: RouteCandidate | undefined, tokIn: number, tokOut: number, status: CallStatus): Promise<Receipt> {
  const cost = status === 'failed_free' ? 0n : costMicro(c.model.price, tokIn, tokOut);
  const providerCost = route ? costMicro({ inPer1m: route.costInPer1m, outPer1m: route.costOutPer1m, unitPrice: 0n }, tokIn, tokOut) : 0n;
  let charged = 0n;
  let overage = 0n;
  let change: Buffer[] | undefined;
  const p = c.principal;
  if (p.kind === 'anon' && (status === 'failed_free' || !d.anon)) {
    await d.anon?.release(p.redemption); // nothing charged: the tokens stay spendable
  }
  await d.db.transaction(async (tx) => {
    if (p.kind === 'anon' && d.anon && status !== 'failed_free') {
      const r = await d.anon.settle(p.redemption, c.callId, cost, p.change, tx);
      charged = r.charged;
      overage = r.overage;
      change = r.change;
    } else if (c.holdId) {
      const r = status === 'failed_free' ? await d.ledger.release({ holdId: c.holdId, meta: { callId: c.callId } }, tx) : await d.ledger.settle({ holdId: c.holdId, cost, meta: { callId: c.callId } }, tx);
      charged = r.charged;
      overage = r.overage;
    } else if (c.principal.kind === 'trial' && cost > 0n) {
      await d.ledger.transfer({ type: 'promo', idemKey: `trial:${c.callId}`, from: { system: 'promo' }, to: { system: 'provider_cost' }, amount: cost, meta: { callId: c.callId, model: c.model.id } }, tx);
    }
    await tx.insert(calls).values({
      id: c.callId,
      accountId: c.principal.kind === 'key' ? c.principal.key.accountId : null,
      keyId: c.principal.kind === 'key' ? c.principal.key.keyId : null,
      modelId: c.model.id,
      kind: c.model.kind,
      providerId: route?.providerId ?? null,
      tokIn,
      tokOut,
      held: c.held,
      cost: charged,
      providerCost,
      priceVersion: c.model.price.version,
      status,
      source: c.principal.kind,
    });
  });
  if (p.kind === 'anon') p.redemption.closed = true;
  d.metrics.calls.inc({ model: c.model.id, status, source: c.principal.kind });
  // Prometheus counters are floats by design; the ledger (source of truth) stays bigint.
  if (charged > 0n) d.metrics.charged.inc({ model: c.model.id }, Number(charged)); // lint-allow-number
  if (overage > 0n) {
    d.metrics.overage.inc({ model: c.model.id }, Number(overage)); // lint-allow-number
    const next = await d.margins.recordOverage(c.model.id, c.inputEstimate, tokIn);
    d.logger.warn({ model: c.model.id, overageMicro: overage.toString(), marginBps: next }, 'actual usage exceeded hold; estimator margin raised');
  }
  return {
    call_id: c.callId,
    model: c.model.id,
    status,
    input_tokens: tokIn,
    output_tokens: tokOut,
    held_usd: microToUsd(c.held),
    charged_usd: microToUsd(charged),
    price_version: c.model.price.version,
    ...(change ? { anon_change: change.map((s) => s.toString('base64url')) } : {}),
  };
}
