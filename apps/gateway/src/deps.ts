import type { AnonCredits, ChangeRequest, Redemption } from '@gw/anon';
import type { ApiKeyService, KeyContext } from '@gw/auth';
import type { Db } from '@gw/db';
import type { Ledger } from '@gw/ledger';
import type { MediaService } from '@gw/media';
import { Counter, Histogram, type Logger, type Readiness, type Registry } from '@gw/observability';
import type { Catalog, MarginTuner } from '@gw/pricing';
import type { Redactor } from '@gw/privacy';
import type { AdapterRegistry, AttestationService, KeyPool } from '@gw/providers';
import type { RateLimiter, Router } from '@gw/router';
import type { TrustProxy } from '@gw/shared';
import type { TrialService } from './trial.ts';

export type Principal =
  | { kind: 'key'; key: KeyContext }
  | { kind: 'trial'; trialId: string }
  /** Anonymous credit tokens: no account, no key, nothing linking the call to an identity. */
  | { kind: 'anon'; redemption: Redemption; change: ChangeRequest | undefined; streaming?: boolean };

export interface GatewayLimits {
  globalRpm: number;
  accountRpm: number;
}

export interface GatewayMetrics {
  calls: Counter<'model' | 'status' | 'source'>;
  charged: Counter<'model'>;
  overage: Counter<'model'>;
  fallbacks: Counter<'provider'>;
  ttfb: Histogram<'provider'>;
}

export function gatewayMetrics(registry: Registry): GatewayMetrics {
  return {
    calls: new Counter({ name: 'gateway_calls_total', help: 'calls by model/status/source', labelNames: ['model', 'status', 'source'], registers: [registry] }),
    charged: new Counter({ name: 'gateway_charged_micro_total', help: 'micro-USD charged', labelNames: ['model'], registers: [registry] }),
    overage: new Counter({ name: 'gateway_overage_micro_total', help: 'actual cost above the hold, absorbed by the platform', labelNames: ['model'], registers: [registry] }),
    fallbacks: new Counter({ name: 'gateway_fallbacks_total', help: 'attempts that failed over to the next route', labelNames: ['provider'], registers: [registry] }),
    ttfb: new Histogram({ name: 'gateway_upstream_ttfb_seconds', help: 'time to first upstream byte/chunk', labelNames: ['provider'], buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30], registers: [registry] }),
  };
}

export interface GatewayDeps {
  logger: Logger;
  readiness: Readiness;
  metrics: GatewayMetrics;
  /** Used for receipt headers, e.g. "Gateway" -> X-Gateway-Charged. */
  brand: string;
  db: Db;
  ledger: Ledger;
  keys: ApiKeyService;
  catalog: Catalog;
  margins: MarginTuner;
  router: Router;
  adapters: AdapterRegistry;
  keyPool: KeyPool;
  limiter: RateLimiter;
  redactor: Redactor;
  trial: TrialService;
  limits: GatewayLimits;
  /** Media jobs (Phase 4). Optional so chat-only deployments/tests can omit it. */
  media?: MediaService;
  mediaSyncTimeoutMs?: number;
  /** Sealed (TEE) models are only routed after a fresh verified attestation. Without it, sealed models are refused. */
  attestation?: AttestationService;
  /** Anonymous credits (RFC 9474 blind signatures). Optional. */
  anon?: AnonCredits;
  /** Operator kill switches ('gateway', 'trial', 'anon_credits'). */
  pauses?: { isPaused(name: 'gateway' | 'trial' | 'anon_credits'): Promise<boolean> };
  http: { trustProxy: TrustProxy; allowedOrigins: string[]; cookieSecure: boolean };
}
