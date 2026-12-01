import { getAddress, type Hex } from 'viem';
import { parseSiweMessage } from 'viem/siwe';
import type { ChainRegistry } from '@gw/chain';
import { AppError } from '@gw/shared';
import type { NonceStore } from './nonce-store.ts';

export class SiweError extends AppError {
  constructor(code: string, message: string, status = 401) {
    super({ status, type: status === 401 ? 'authentication_error' : 'invalid_request_error', message, code });
  }
}

export interface SiweConfig {
  /** Expected `domain` (RFC 3986 authority, e.g. "app.example.com" or "localhost:3000"). */
  domain: string;
  /** Allowed origins for the `uri` field. */
  allowedOrigins: string[];
  /** Max age of `issuedAt` (defaults to the nonce TTL). */
  maxAgeSec?: number;
  clockSkewSec?: number;
}

export interface SiweResult {
  address: `0x${string}`;
  chainId: number;
}

/**
 * EIP-4361 verification. Signature check goes through viem `verifyMessage`, which handles
 * EOAs (ecrecover), deployed smart wallets (EIP-1271) and counterfactual ones (EIP-6492) via the chain's RPC.
 * The nonce is consumed only AFTER a valid signature, atomically, so a message can be used exactly once.
 */
export class SiweVerifier {
  readonly #chains: ChainRegistry;
  readonly #nonces: NonceStore;
  readonly #cfg: Required<SiweConfig>;
  readonly #now: () => Date;

  constructor(opts: { chains: ChainRegistry; nonces: NonceStore; config: SiweConfig; now?: () => Date }) {
    this.#chains = opts.chains;
    this.#nonces = opts.nonces;
    this.#cfg = { maxAgeSec: 600, clockSkewSec: 60, ...opts.config };
    this.#now = opts.now ?? (() => new Date());
  }

  issueNonce(): Promise<string> {
    return this.#nonces.issue(this.#cfg.maxAgeSec);
  }

  async verify(message: string, signature: Hex): Promise<SiweResult> {
    if (typeof message !== 'string' || message.length > 4096) throw new SiweError('siwe_invalid', 'invalid SIWE message', 400);
    if (!/^0x[0-9a-fA-F]+$/.test(signature) || signature.length > 20_000) throw new SiweError('siwe_invalid', 'invalid signature', 400);

    let m: ReturnType<typeof parseSiweMessage>;
    try {
      m = parseSiweMessage(message);
    } catch {
      throw new SiweError('siwe_invalid', 'unparseable SIWE message', 400);
    }
    if (!m.address || !m.chainId || !m.domain || !m.nonce || !m.uri || !m.version || !m.issuedAt) {
      throw new SiweError('siwe_invalid', 'SIWE message is missing required fields', 400);
    }
    if (m.version !== '1') throw new SiweError('siwe_invalid', 'unsupported SIWE version', 400);
    if (m.domain !== this.#cfg.domain) throw new SiweError('siwe_domain', 'SIWE domain mismatch');

    let origin: string;
    try {
      origin = new URL(m.uri).origin;
    } catch {
      throw new SiweError('siwe_invalid', 'invalid SIWE uri', 400);
    }
    if (!this.#cfg.allowedOrigins.includes(origin)) throw new SiweError('siwe_uri', 'SIWE uri not allowed');
    if (!this.#chains.isEnabled(m.chainId)) throw new SiweError('siwe_chain', 'chain not supported', 400);

    const now = this.#now().getTime();
    const skew = this.#cfg.clockSkewSec * 1000;
    if (m.expirationTime && m.expirationTime.getTime() <= now) throw new SiweError('siwe_expired', 'SIWE message expired');
    if (m.notBefore && m.notBefore.getTime() > now + skew) throw new SiweError('siwe_not_yet_valid', 'SIWE message not yet valid');
    if (m.issuedAt.getTime() > now + skew || now - m.issuedAt.getTime() > this.#cfg.maxAgeSec * 1000) {
      throw new SiweError('siwe_stale', 'SIWE message issuedAt out of range');
    }
    if (!(await this.#nonces.exists(m.nonce))) throw new SiweError('siwe_nonce', 'unknown or used nonce');

    const address = getAddress(m.address);
    const client = this.#chains.client(m.chainId);
    const unavailable = () =>
      new AppError({ status: 503, type: 'service_unavailable', message: 'signature verification unavailable', code: 'rpc_unavailable' });
    let valid: boolean;
    try {
      valid = await client.verifyMessage({ address, message, signature });
    } catch {
      throw unavailable();
    }
    if (!valid) {
      // viem reports RPC failures during contract-wallet checks as "invalid". Probe the chain so an outage
      // becomes a retryable 503 (nonce kept) instead of a misleading auth failure. EOAs never reach this
      // when the RPC is down, because viem falls back to local ecrecover for them.
      try {
        await client.getChainId();
      } catch {
        throw unavailable();
      }
      throw new SiweError('siwe_signature', 'invalid signature');
    }
    if (!(await this.#nonces.consume(m.nonce))) throw new SiweError('siwe_nonce', 'unknown or used nonce');
    return { address, chainId: m.chainId };
  }
}
