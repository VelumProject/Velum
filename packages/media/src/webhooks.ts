import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { and, count, eq, sql } from 'drizzle-orm';
import { webhookDeliveries, webhooks, type Db } from '@gw/db';
import { openString, seal, type Kms } from '@gw/crypto';
import type { JobQueue } from '@gw/queue';
import { Errors } from '@gw/shared';

export const WEBHOOK_EVENTS = ['job.completed', 'job.failed', 'deposit.credited'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number] | 'webhook.test';
export const WEBHOOK_QUEUE = 'webhooks';
const SECRET_AAD = 'webhooks.secret';
const MAX_PER_ACCOUNT = 5;
const DISABLE_AFTER = 20;

// ---------------------------------------------------------------- signatures

/** Header value: `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>` (Stripe-style, replay-resistant). */
export function signPayload(secret: string, body: string, ts = Math.floor(Date.now() / 1000)): string {
  return `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
}

/** Receiver-side helper (documented for customers). Rejects stale timestamps to stop replays. */
export function verifySignature(secret: string, header: string, body: string, toleranceSec = 300, now = Math.floor(Date.now() / 1000)): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const ts = Number(parts.t);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > toleranceSec || !parts.v1) return false;
  const expect = Buffer.from(createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex'));
  const got = Buffer.from(parts.v1);
  return expect.length === got.length && timingSafeEqual(expect, got);
}

// ---------------------------------------------------------------- SSRF guard

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');

export function isPrivateAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return PRIVATE.check(ip, 'ipv4');
  if (fam === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return PRIVATE.check(mapped[1]!, 'ipv4');
    return PRIVATE.check(ip, 'ipv6');
  }
  return true;
}

export interface UrlPolicy {
  /** Tests/dev only: allow http:// and private/loopback targets. */
  allowPrivate: boolean;
}

export function validateWebhookUrl(raw: string, policy: UrlPolicy): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw Errors.badRequest('url must be a valid absolute URL', 'url');
  }
  if (raw.length > 2048) throw Errors.badRequest('url too long', 'url');
  if (u.username || u.password) throw Errors.badRequest('url must not contain credentials', 'url');
  if (!policy.allowPrivate) {
    if (u.protocol !== 'https:') throw Errors.badRequest('webhook url must use https', 'url');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || (isIP(host) && isPrivateAddress(host))) {
      throw Errors.badRequest('webhook url must be publicly reachable', 'url');
    }
  } else if (u.protocol !== 'https:' && u.protocol !== 'http:') throw Errors.badRequest('url must be http(s)', 'url');
  return u;
}

/**
 * POST with the SSRF check done at CONNECT time (custom DNS lookup), so DNS rebinding between validation and
 * connection can't reach internal addresses. No redirects are followed; the response body is not read.
 */
export function postJson(url: URL, body: string, headers: Record<string, string>, policy: UrlPolicy, timeoutMs = 5_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const lookup = (hostname: string, options: object, cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void) => {
      dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
        if (err) return cb(err, '', 0);
        const list = addrs as LookupAddress[];
        if (!policy.allowPrivate && list.some((a) => isPrivateAddress(a.address))) return cb(new Error('webhook target resolves to a private address'), '', 0);
        const opts = options as { all?: boolean };
        if (opts.all) cb(null, list);
        else cb(null, list[0]!.address, list[0]!.family);
      });
    };
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body).toString(), ...headers }, lookup: lookup as never, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('timeout', () => req.destroy(new Error('webhook timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

// ---------------------------------------------------------------- service

export interface WebhookView {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  disabledReason: string | null;
  createdAt: Date;
}

/**
 * Per-account HMAC-signed webhooks. Emission is idempotent per (webhook, event id); delivery runs on the
 * queue with exponential backoff; endpoints that keep failing get disabled. Payloads carry ids/status/amounts only.
 */
export class WebhookService {
  readonly #db: Db;
  readonly #kms: Kms;
  readonly #queue: JobQueue;
  readonly #policy: UrlPolicy;
  readonly #brand: string;

  constructor(opts: { db: Db; kms: Kms; queue: JobQueue; brand: string; allowPrivate?: boolean }) {
    this.#db = opts.db;
    this.#kms = opts.kms;
    this.#queue = opts.queue;
    this.#policy = { allowPrivate: opts.allowPrivate ?? false };
    this.#brand = opts.brand.replace(/[^A-Za-z0-9]/g, '') || 'Gateway';
  }

  get signatureHeader(): string {
    return `X-${this.#brand}-Signature`;
  }

  async create(accountId: string, input: { url: string; events: string[] }): Promise<{ secret: string; view: WebhookView }> {
    const url = validateWebhookUrl(input.url, this.#policy);
    const events = [...new Set(input.events)];
    if (!events.length || events.some((e) => !(WEBHOOK_EVENTS as readonly string[]).includes(e))) {
      throw Errors.badRequest(`events must be a non-empty subset of ${WEBHOOK_EVENTS.join(', ')}`, 'events');
    }
    const [{ n } = { n: 0 }] = await this.#db.select({ n: count() }).from(webhooks).where(eq(webhooks.accountId, accountId));
    if (n >= MAX_PER_ACCOUNT) throw Errors.badRequest(`at most ${MAX_PER_ACCOUNT} webhooks per account`);
    const secret = `whsec_${randomBytes(24).toString('base64url')}`;
    const [row] = await this.#db
      .insert(webhooks)
      .values({ accountId, url: url.toString(), events, secretEnc: await seal(this.#kms, secret, SECRET_AAD) })
      .returning();
    return { secret, view: this.#view(row!) };
  }

  #view(r: typeof webhooks.$inferSelect): WebhookView {
    return { id: r.id, url: r.url, events: r.events, enabled: r.enabled, disabledReason: r.disabledReason, createdAt: r.createdAt };
  }

  async list(accountId: string): Promise<WebhookView[]> {
    return (await this.#db.select().from(webhooks).where(eq(webhooks.accountId, accountId))).map((r) => this.#view(r));
  }

  async remove(accountId: string, id: string): Promise<void> {
    await this.#db.transaction(async (tx) => {
      const [w] = await tx.select({ id: webhooks.id }).from(webhooks).where(and(eq(webhooks.id, id), eq(webhooks.accountId, accountId)));
      if (!w) throw Errors.notFound('webhook not found');
      await tx.delete(webhookDeliveries).where(eq(webhookDeliveries.webhookId, id));
      await tx.delete(webhooks).where(eq(webhooks.id, id));
    });
  }

  async setEnabled(accountId: string, id: string, enabled: boolean): Promise<void> {
    const r = await this.#db
      .update(webhooks)
      .set({ enabled, ...(enabled ? { consecutiveFailures: 0, disabledReason: null } : {}) })
      .where(and(eq(webhooks.id, id), eq(webhooks.accountId, accountId)))
      .returning({ id: webhooks.id });
    if (!r.length) throw Errors.notFound('webhook not found');
  }

  /** Queue a delivery to every enabled webhook of the account subscribed to `event`. Idempotent per eventId. */
  async emit(accountId: string, event: WebhookEvent, eventId: string, data: Record<string, unknown>, onlyWebhookId?: string): Promise<number> {
    const hooks = await this.#db.select().from(webhooks).where(and(eq(webhooks.accountId, accountId), eq(webhooks.enabled, true)));
    let queued = 0;
    for (const h of hooks) {
      if (onlyWebhookId ? h.id !== onlyWebhookId : !h.events.includes(event)) continue;
      const payload = { id: eventId, type: event, created: Math.floor(Date.now() / 1000), data };
      const [d] = await this.#db.insert(webhookDeliveries).values({ webhookId: h.id, eventId, event, payload }).onConflictDoNothing().returning({ id: webhookDeliveries.id });
      if (!d) continue;
      await this.#queue.add(WEBHOOK_QUEUE, 'deliver', { deliveryId: d.id }, { jobId: d.id, attempts: 8, backoffMs: 10_000 });
      queued++;
    }
    return queued;
  }

  async test(accountId: string, id: string): Promise<void> {
    const [w] = await this.#db.select({ id: webhooks.id }).from(webhooks).where(and(eq(webhooks.id, id), eq(webhooks.accountId, accountId)));
    if (!w) throw Errors.notFound('webhook not found');
    await this.emit(accountId, 'webhook.test', `test_${randomBytes(8).toString('hex')}`, { message: 'This is a test event.' }, id);
  }

  /** Queue processor. Throws on non-2xx so the queue retries with backoff. */
  async deliver(deliveryId: string, attempt: { made: number; max: number }): Promise<'delivered' | 'skipped'> {
    const [row] = await this.#db
      .select({ d: webhookDeliveries, w: webhooks })
      .from(webhookDeliveries)
      .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
      .where(eq(webhookDeliveries.id, deliveryId));
    if (!row || row.d.status !== 'pending' || !row.w.enabled) return 'skipped';
    const body = JSON.stringify(row.d.payload);
    const secret = await openString(this.#kms, row.w.secretEnc, SECRET_AAD);
    let status = 0;
    try {
      status = await postJson(validateWebhookUrl(row.w.url, this.#policy), body, { [this.signatureHeader]: signPayload(secret, body), 'user-agent': `${this.#brand}-Webhooks/1` }, this.#policy);
    } catch {
      status = 0;
    }
    const ok = status >= 200 && status < 300;
    const final = !ok && attempt.made + 1 >= attempt.max;
    await this.#db.transaction(async (tx) => {
      await tx
        .update(webhookDeliveries)
        .set({ attempts: sql`${webhookDeliveries.attempts} + 1`, lastStatusCode: status, ...(ok ? { status: 'delivered', deliveredAt: new Date() } : final ? { status: 'failed' } : {}) })
        .where(eq(webhookDeliveries.id, deliveryId));
      if (ok) await tx.update(webhooks).set({ consecutiveFailures: 0 }).where(eq(webhooks.id, row.w.id));
      if (final) {
        const [w] = await tx
          .update(webhooks)
          .set({ consecutiveFailures: sql`${webhooks.consecutiveFailures} + 1` })
          .where(eq(webhooks.id, row.w.id))
          .returning({ n: webhooks.consecutiveFailures });
        if ((w?.n ?? 0) >= DISABLE_AFTER) await tx.update(webhooks).set({ enabled: false, disabledReason: `disabled after ${DISABLE_AFTER} failed deliveries` }).where(eq(webhooks.id, row.w.id));
      }
    });
    if (!ok) throw new Error(`webhook delivery failed (status ${status})`);
    return 'delivered';
  }
}
