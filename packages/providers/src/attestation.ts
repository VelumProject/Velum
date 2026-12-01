import { createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto';

/**
 * Remote attestation of TEE-hosted ("sealed") models. A provider serves `GET {baseUrl}/attestation?nonce=…`
 * returning a report that binds (platform, code measurement, enclave public key) to our fresh nonce, signed by
 * the platform's attestation root. Real platforms (AMD SEV-SNP, Intel TDX, AWS Nitro, NVIDIA CC) need their own
 * AttestationVerifier; `Ed25519AttestationVerifier` is the reference / mock verifier.
 */
export interface AttestationReport {
  platform: string;
  /** Hex digest of the code/model image running in the enclave. */
  measurement: string;
  /** Enclave key clients may encrypt to (base64 SPKI). */
  enclave_public_key: string;
  nonce: string;
  /** Unix seconds. */
  issued_at: number;
  /** base64 signature over `reportPayload(report)`. */
  signature: string;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

export interface AttestationVerifier {
  verify(report: AttestationReport, expect: { nonce: string; nowSec: number }): VerifyResult | Promise<VerifyResult>;
  /** Published policy (shown on /v1/attestation). */
  policy(): { platforms: string[]; allowed_measurements: string[]; max_age_seconds: number };
}

export const reportPayload = (r: Omit<AttestationReport, 'signature'>) =>
  Buffer.from(JSON.stringify({ platform: r.platform, measurement: r.measurement, enclave_public_key: r.enclave_public_key, nonce: r.nonce, issued_at: r.issued_at }));

/** Ed25519 key from a 32-byte seed (dev/test attestation roots; deterministic across restarts). */
export function ed25519FromSeed(seed: Buffer): { privateKey: KeyObject; publicKeyB64: string } {
  if (seed.length !== 32) throw new Error('seed must be 32 bytes');
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKeyB64: createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64') };
}

export function signReport(privateKey: KeyObject, r: Omit<AttestationReport, 'signature'>): AttestationReport {
  return { ...r, signature: sign(null, reportPayload(r), privateKey).toString('base64') };
}

/** Verifies Ed25519-signed reports against configured roots, a measurement allow-list, the nonce and freshness. */
export class Ed25519AttestationVerifier implements AttestationVerifier {
  readonly #roots: Map<string, KeyObject>;
  readonly #measurements: Set<string>;
  readonly #maxAgeSec: number;

  constructor(o: { roots: Record<string, string>; measurements: string[]; maxAgeSec?: number }) {
    this.#roots = new Map(Object.entries(o.roots).map(([p, k]) => [p, createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' })]));
    this.#measurements = new Set(o.measurements.map((m) => m.toLowerCase()));
    this.#maxAgeSec = o.maxAgeSec ?? 600;
  }

  verify(r: AttestationReport, expect: { nonce: string; nowSec: number }): VerifyResult {
    const root = this.#roots.get(r.platform);
    if (!root) return { ok: false, reason: `untrusted platform "${String(r.platform).slice(0, 32)}"` };
    let sigOk = false;
    try {
      sigOk = verify(null, reportPayload(r), root, Buffer.from(r.signature, 'base64'));
    } catch {
      sigOk = false;
    }
    if (!sigOk) return { ok: false, reason: 'bad report signature' };
    if (r.nonce !== expect.nonce) return { ok: false, reason: 'nonce mismatch (replayed report)' };
    if (!this.#measurements.has(String(r.measurement).toLowerCase())) return { ok: false, reason: 'measurement not in the allow-list' };
    if (r.issued_at > expect.nowSec + 30 || expect.nowSec - r.issued_at > this.#maxAgeSec) return { ok: false, reason: 'report too old or from the future' };
    return { ok: true };
  }

  policy() {
    return { platforms: [...this.#roots.keys()], allowed_measurements: [...this.#measurements], max_age_seconds: this.#maxAgeSec };
  }
}

export interface AttestationState {
  providerId: string;
  status: 'valid' | 'stale' | 'invalid';
  reason?: string;
  report?: AttestationReport;
  /** Unix ms of the last successful verification. */
  verifiedAt?: number;
  checkedAt: number;
}

/**
 * Per-provider attestation cache used by the gateway's sealed-model routing. A verification stays valid for
 * `maxAgeMs`; after that the next request re-attests inline (single-flight per provider). A provider whose
 * report is invalid, or that can't be re-attested in time, is NOT routed to: sealed calls fail closed.
 */
export class AttestationService {
  readonly verifier: AttestationVerifier;
  readonly maxAgeMs: number;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #state = new Map<string, AttestationState>();
  readonly #inflight = new Map<string, Promise<AttestationState>>();

  constructor(o: { verifier: AttestationVerifier; maxAgeMs?: number; timeoutMs?: number; fetch?: typeof fetch }) {
    this.verifier = o.verifier;
    this.maxAgeMs = o.maxAgeMs ?? 5 * 60_000;
    this.#timeoutMs = o.timeoutMs ?? 5_000;
    this.#fetch = o.fetch ?? fetch;
  }

  peek(providerId: string): AttestationState | undefined {
    return this.#state.get(providerId);
  }

  async check(t: { providerId: string; baseUrl: string }, now = Date.now()): Promise<AttestationState> {
    const cur = this.#state.get(t.providerId);
    if (cur?.status === 'valid' && cur.verifiedAt !== undefined && now - cur.verifiedAt < this.maxAgeMs) return cur;
    let p = this.#inflight.get(t.providerId);
    if (!p) {
      p = this.#refresh(t, now).finally(() => this.#inflight.delete(t.providerId));
      this.#inflight.set(t.providerId, p);
    }
    return p;
  }

  async #refresh(t: { providerId: string; baseUrl: string }, now: number): Promise<AttestationState> {
    const prev = this.#state.get(t.providerId);
    const nonce = randomBytes(16).toString('hex');
    let next: AttestationState;
    try {
      const res = await this.#fetch(`${t.baseUrl.replace(/\/$/, '')}/attestation?nonce=${nonce}`, { signal: AbortSignal.timeout(this.#timeoutMs), headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`attestation endpoint answered ${res.status}`);
      const report = (await res.json()) as AttestationReport;
      const v = await this.verifier.verify(report, { nonce, nowSec: Math.floor(now / 1000) });
      next = v.ok ? { providerId: t.providerId, status: 'valid', report, verifiedAt: now, checkedAt: now } : { providerId: t.providerId, status: 'invalid', reason: v.reason, report, checkedAt: now };
    } catch (e) {
      // Could not re-attest: a previously valid enclave is now merely "stale", which is still refused.
      const reason = e instanceof Error ? e.message.slice(0, 120) : 'attestation fetch failed';
      next = prev?.verifiedAt !== undefined ? { ...prev, status: 'stale', reason, checkedAt: now } : { providerId: t.providerId, status: 'invalid', reason, checkedAt: now };
    }
    this.#state.set(t.providerId, next);
    return next;
  }
}
