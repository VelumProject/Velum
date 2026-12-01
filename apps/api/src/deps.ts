import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance, RawServerDefault } from 'fastify';
import type { AccountService, AdminService, ApiKeyService, SessionService, SiweVerifier } from '@gw/auth';
import type { AnonCredits } from '@gw/anon';
import type { Db } from '@gw/db';
import type { PauseSwitches, StatusService } from '@gw/transparency';
import type { HolderEpochs } from '@gw/economy';
import type { RateLimiter } from '@gw/router';
import type { PromoService } from './services/promo.ts';
import type { BillingCommitter } from '@gw/economy';
import type { Ledger } from '@gw/ledger';
import type { WebhookService } from '@gw/media';
import type { DepositAddressService } from '@gw/onchain';
import type { Logger, Readiness } from '@gw/observability';
import type { TrustProxy } from '@gw/shared';

export type ApiApp = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, Logger>;

export interface ApiDeps {
  logger: Logger;
  readiness: Readiness;
  buildSha: string;
  db: Db;
  ledger: Ledger;
  siwe: SiweVerifier;
  accounts: AccountService;
  sessions: SessionService;
  keys: ApiKeyService;
  admin: AdminService;
  /** Optional: webhook management (needs the job queue). */
  webhooks?: WebhookService;
  /** Optional: deposit addresses (needs chain RPC). */
  depositAddresses?: DepositAddressService;
  /** Optional: billing-receipt inclusion proofs (needs the chain registry with deployments). */
  receipts?: Pick<BillingCommitter, 'proof'>;
  /** Public transparency status (GET /api/status). */
  status?: Pick<StatusService, 'get'>;
  /** Anonymous credit issuance. */
  anon?: Pick<AnonCredits, 'issue'>;
  promo?: PromoService;
  /** Holder-credit claim proofs. */
  rewards?: Pick<HolderEpochs, 'claimData'>;
  /** Brute-force protection (SIWE endpoints, promo redemption). */
  limiter?: RateLimiter;
  /** Keyed, rotating hash of a client IP for limiter keys (e.g. HMAC(ip, day)). */
  ipHash?: (ip: string) => string;
  brand?: string;
  pauses?: PauseSwitches;
  http: {
    allowedOrigins: string[];
    cookieSecure: boolean;
    /** Fastify trustProxy. Only used to compute the hashed client IP. */
    trustProxy: TrustProxy;
  };
}
