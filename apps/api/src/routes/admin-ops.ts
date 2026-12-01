import type { FastifyRequest } from 'fastify';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeAudit, type AdminRole } from '@gw/auth';
import { accounts, creditClaims, deposits, modelCatalog, modelKind, modelPrices, pauseSwitches, providerKind, providerRoutes, providers } from '@gw/db';
import { approveDeposit, rejectDeposit, ReviewError } from '@gw/onchain';
import { AppError, Errors, microToUsd } from '@gw/shared';
import { PAUSE_SWITCHES, type PauseName } from '@gw/transparency';
import type { ApiApp, ApiDeps } from '../deps.ts';
import { cookieNames, parseBody, parseId, usdString } from '../http.ts';
import { doc } from '../openapi.ts';
import { Ok } from '../schemas.ts';

const modelBody = z
  .object({
    name: z.string().min(1).max(128),
    maker: z.string().min(1).max(64),
    kind: z.enum(modelKind.enumValues),
    context: z.number().int().min(0),
    max_output: z.number().int().min(0).default(4096),
    family: z.enum(['openai', 'anthropic', 'google', 'generic']).default('generic'),
    vision: z.boolean().default(false),
    tools: z.boolean().default(false),
    free_trial: z.boolean().default(false),
    sealed: z.boolean().default(false),
    enabled: z.boolean().default(true),
  })
  .strict();
const priceBody = z
  .object({
    in_per_1m_usd: usdString,
    out_per_1m_usd: usdString,
    unit_price_usd: usdString.optional(),
    list_price_usd: usdString.optional(),
    list_source: z.string().max(64).optional(),
    effective_from: z.iso.datetime().optional().describe('default: now; a future time schedules the change'),
  })
  .strict();
const providerBody = z.object({ kind: z.enum(providerKind.enumValues), base_url: z.url(), enabled: z.boolean().default(true) }).strict();
const routeBody = z
  .object({
    model_id: z.string().min(1),
    provider_id: z.string().min(1),
    upstream_model: z.string().min(1).max(128),
    priority: z.number().int().min(0).max(100).default(0),
    weight: z.number().int().min(0).max(1000).default(1),
    enabled: z.boolean().default(true),
    cost_in_per_1m_usd: usdString.prefault('0'),
    cost_out_per_1m_usd: usdString.prefault('0'),
  })
  .strict();
const approveBody = z.object({ usd: usdString.optional().describe('override the proposed value (required for unpriced deposits)') }).strict();
const rejectBody = z.object({ note: z.string().min(3).max(300) }).strict();
const statusBody = z.object({ status: z.enum(['active', 'suspended']), reason: z.string().min(3).max(300) }).strict();
const promoCreate = z
  .object({
    code: z.string().min(6).max(40).optional().describe('omit to generate one'),
    label: z.string().min(1).max(64),
    amount_usd: usdString,
    max_redemptions: z.number().int().min(1).max(1_000_000),
    expires_at: z.iso.datetime().optional(),
    sybil_rules: z
      .object({
        min_wallet_age_days: z.number().int().min(1).max(3650).optional(),
        min_tx_count: z.number().int().min(1).max(100_000).optional(),
        chain_id: z.number().int().optional(),
        account_created_before_code: z.boolean().optional(),
      })
      .strict()
      .refine((r) => (r.min_tx_count === undefined && r.min_wallet_age_days === undefined) || r.chain_id !== undefined, 'chain_id is required for wallet rules')
      .default({}),
  })
  .strict();
const pauseBody = z.object({ paused: z.boolean(), reason: z.string().min(3).max(300) }).strict();
const auditQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().regex(/^\d+$/).optional(), action: z.string().max(64).optional(), target: z.string().max(128).optional() }).strict();

const conflict = (message: string) => new AppError({ status: 409, type: 'invalid_request_error', message, code: 'conflict' });

export function registerAdminOpsRoutes(app: ApiApp, d: ApiDeps): void {
  const names = cookieNames(d.http.cookieSecure);
  const auth = (req: FastifyRequest, min: AdminRole) => d.admin.authenticate(req.cookies[names.admin], min);
  const A = (summary: string, role: AdminRole, extra: Partial<Parameters<typeof doc>[0]> = {}) => doc({ summary, tags: ['admin'], auth: 'admin', role, ...extra });

  // ---------------------------------------------------------------- catalog & versioned prices
  app.get('/api/admin/models', A('Model catalog with every price version', 'viewer'), async (req) => {
    await auth(req, 'viewer');
    const models = await d.db.select().from(modelCatalog).orderBy(asc(modelCatalog.id));
    const prices = await d.db.select().from(modelPrices).orderBy(asc(modelPrices.modelId), desc(modelPrices.version));
    return {
      data: models.map((m) => ({
        ...m,
        prices: prices
          .filter((p) => p.modelId === m.id)
          .map((p) => ({ version: p.version, in_per_1m_usd: microToUsd(p.inPer1m), out_per_1m_usd: microToUsd(p.outPer1m), unit_price_usd: microToUsd(p.unitPrice), list_price_usd: p.listPrice === null ? null : microToUsd(p.listPrice), list_source: p.listSource, effective_from: p.effectiveFrom })),
      })),
    };
  });

  app.put<{ Params: { id: string } }>('/api/admin/models/:id', A('Create or update a model (catalog version is bumped)', 'operator', { body: modelBody }), async (req) => {
    const p = await auth(req, 'operator');
    const b = parseBody(modelBody, req.body);
    const id = req.params.id;
    if (!/^[a-z0-9][a-z0-9._/-]{1,127}$/.test(id)) throw Errors.badRequest('invalid model id');
    const values = { name: b.name, maker: b.maker, kind: b.kind, context: b.context, maxOutput: b.max_output, family: b.family, vision: b.vision, tools: b.tools, freeTrial: b.free_trial, sealed: b.sealed, enabled: b.enabled };
    return d.db.transaction(async (tx) => {
      const [before] = await tx.select().from(modelCatalog).where(eq(modelCatalog.id, id));
      const [row] = await tx
        .insert(modelCatalog)
        .values({ id, ...values })
        .onConflictDoUpdate({ target: modelCatalog.id, set: { ...values, version: sql`${modelCatalog.version} + 1` } })
        .returning();
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: before ? 'catalog.update' : 'catalog.create', target: id, diff: { before: before ?? null, after: values } });
      return row;
    });
  });

  app.post<{ Params: { id: string } }>('/api/admin/models/:id/prices', A('Publish a new price version (old versions are never edited)', 'operator', { body: priceBody, status: 201 }), async (req, reply) => {
    const p = await auth(req, 'operator');
    const b = parseBody(priceBody, req.body);
    const id = req.params.id;
    const out = await d.db.transaction(async (tx) => {
      const [m] = await tx.select({ id: modelCatalog.id }).from(modelCatalog).where(eq(modelCatalog.id, id)).for('update');
      if (!m) throw Errors.notFound('Unknown model');
      const [{ v } = { v: 0 }] = await tx.select({ v: sql<number>`coalesce(max(${modelPrices.version}), 0)::int` }).from(modelPrices).where(eq(modelPrices.modelId, id));
      const version = v + 1;
      await tx.insert(modelPrices).values({
        modelId: id,
        version,
        inPer1m: b.in_per_1m_usd,
        outPer1m: b.out_per_1m_usd,
        unitPrice: b.unit_price_usd ?? 0n,
        listPrice: b.list_price_usd ?? null,
        listSource: b.list_source ?? null,
        effectiveFrom: b.effective_from ? new Date(b.effective_from) : new Date(),
      });
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: 'price.publish', target: id, diff: { version, in: microToUsd(b.in_per_1m_usd), out: microToUsd(b.out_per_1m_usd), effective_from: b.effective_from ?? 'now' } });
      return { model_id: id, version };
    });
    reply.status(201);
    return out;
  });

  // ---------------------------------------------------------------- providers & routes
  app.get('/api/admin/providers', A('Providers and routes (no credentials, no balances)', 'viewer'), async (req) => {
    await auth(req, 'viewer');
    const [ps, rs] = await Promise.all([d.db.select().from(providers).orderBy(asc(providers.id)), d.db.select().from(providerRoutes).orderBy(asc(providerRoutes.modelId), asc(providerRoutes.priority))]);
    return {
      providers: ps,
      routes: rs.map((r) => ({ model_id: r.modelId, provider_id: r.providerId, upstream_model: r.upstreamModel, priority: r.priority, weight: r.weight, enabled: r.enabled, cost_in_per_1m_usd: microToUsd(r.costInPer1m), cost_out_per_1m_usd: microToUsd(r.costOutPer1m) })),
    };
  });

  app.put<{ Params: { id: string } }>('/api/admin/providers/:id', A('Create or update a provider', 'owner', { body: providerBody }), async (req) => {
    const p = await auth(req, 'owner');
    const b = parseBody(providerBody, req.body);
    const id = req.params.id;
    if (!/^[A-Za-z0-9_-]{2,64}$/.test(id)) throw Errors.badRequest('invalid provider id');
    await d.db.transaction(async (tx) => {
      await tx.insert(providers).values({ id, kind: b.kind, baseUrl: b.base_url, enabled: b.enabled }).onConflictDoUpdate({ target: providers.id, set: { kind: b.kind, baseUrl: b.base_url, enabled: b.enabled } });
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: 'provider.upsert', target: id, diff: { kind: b.kind, base_url: b.base_url, enabled: b.enabled } });
    });
    return { ok: true as const };
  });

  app.put('/api/admin/routes', A('Create or update a model -> provider route', 'operator', { body: routeBody, response: Ok }), async (req) => {
    const p = await auth(req, 'operator');
    const b = parseBody(routeBody, req.body);
    await d.db.transaction(async (tx) => {
      const [m] = await tx.select({ id: modelCatalog.id }).from(modelCatalog).where(eq(modelCatalog.id, b.model_id));
      const [pr] = await tx.select({ id: providers.id }).from(providers).where(eq(providers.id, b.provider_id));
      if (!m || !pr) throw Errors.notFound('Unknown model or provider');
      const set = { upstreamModel: b.upstream_model, priority: b.priority, weight: b.weight, enabled: b.enabled, costInPer1m: b.cost_in_per_1m_usd, costOutPer1m: b.cost_out_per_1m_usd };
      await tx.insert(providerRoutes).values({ modelId: b.model_id, providerId: b.provider_id, ...set }).onConflictDoUpdate({ target: [providerRoutes.modelId, providerRoutes.providerId], set });
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: 'route.upsert', target: `${b.model_id}|${b.provider_id}`, diff: { ...b, cost_in_per_1m_usd: microToUsd(b.cost_in_per_1m_usd), cost_out_per_1m_usd: microToUsd(b.cost_out_per_1m_usd) } });
    });
    return { ok: true as const };
  });

  // ---------------------------------------------------------------- review queue
  app.get('/api/admin/review', A('Deposits and credit claims awaiting review', 'viewer'), async (req) => {
    await auth(req, 'viewer');
    const deps = await d.db.select().from(deposits).where(eq(deposits.status, 'review')).orderBy(asc(deposits.createdAt)).limit(200);
    const claims = await d.db.select().from(creditClaims).where(eq(creditClaims.status, 'review')).orderBy(asc(creditClaims.createdAt)).limit(200);
    return {
      deposits: deps.map((x) => ({ ref: x.ref, account_id: x.accountId, chain_id: x.chainId, asset_id: x.assetId, amount_raw: x.amountRaw.toString(), proposed_usd: x.usdMicro === null ? null : microToUsd(x.usdMicro), note: x.note, tx_hash: x.txHash, created_at: x.createdAt })),
      claims: claims.map((c) => ({ ref: c.ref, account_id: c.accountId, chain_id: c.chainId, epoch: c.epoch.toString(), amount_usd: microToUsd(c.amountMicro), note: c.note, created_at: c.createdAt })),
    };
  });

  app.post<{ Params: { ref: string } }>('/api/admin/deposits/:ref/approve', A('Credit a deposit held for review', 'operator', { body: approveBody }), async (req) => {
    const p = await auth(req, 'operator');
    const b = parseBody(approveBody, req.body);
    try {
      const amount = await approveDeposit({ db: d.db, ledger: d.ledger, webhooks: d.webhooks }, req.params.ref, p.adminId, b.usd);
      return { ref: req.params.ref, credited_usd: microToUsd(amount) };
    } catch (e) {
      if (e instanceof ReviewError) throw conflict(e.message);
      throw e;
    }
  });

  app.post<{ Params: { ref: string } }>('/api/admin/deposits/:ref/reject', A('Reject a deposit held for review', 'operator', { body: rejectBody, response: Ok }), async (req) => {
    const p = await auth(req, 'operator');
    const b = parseBody(rejectBody, req.body);
    try {
      await rejectDeposit({ db: d.db }, req.params.ref, p.adminId, b.note);
    } catch (e) {
      if (e instanceof ReviewError) throw conflict(e.message);
      throw e;
    }
    return { ok: true as const };
  });

  app.post<{ Params: { id: string } }>('/api/admin/accounts/:id/status', A('Suspend or reactivate an account', 'owner', { body: statusBody, response: Ok }), async (req) => {
    const p = await auth(req, 'owner');
    const b = parseBody(statusBody, req.body);
    const id = parseId(req.params.id);
    await d.db.transaction(async (tx) => {
      const [before] = await tx.select({ status: accounts.status }).from(accounts).where(eq(accounts.id, id));
      if (!before) throw Errors.notFound('Unknown account');
      await tx.update(accounts).set({ status: b.status }).where(eq(accounts.id, id));
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: `account.${b.status === 'active' ? 'reactivate' : 'suspend'}`, target: id, diff: { from: before.status, to: b.status, reason: b.reason } });
    });
    return { ok: true as const };
  });

  // ---------------------------------------------------------------- promo codes
  app.get('/api/admin/promo', A('Promo codes (codes themselves are never stored)', 'viewer'), async (req) => {
    await auth(req, 'viewer');
    if (!d.promo) throw Errors.notImplemented();
    return { data: (await d.promo.list(200)).map((v) => ({ ...v, amount: undefined, amount_usd: microToUsd(v.amount) })) };
  });

  app.post('/api/admin/promo', A('Create a promo code (the code is shown once)', 'operator', { body: promoCreate, status: 201 }), async (req, reply) => {
    const p = await auth(req, 'operator');
    if (!d.promo) throw Errors.notImplemented();
    const b = parseBody(promoCreate, req.body);
    const { code, view } = await d.promo.create(p.adminId, { code: b.code, label: b.label, amount: b.amount_usd, maxRedemptions: b.max_redemptions, expiresAt: b.expires_at ? new Date(b.expires_at) : undefined, sybilRules: b.sybil_rules });
    reply.status(201);
    return { code, notice: 'Store this code now. Only its HMAC is kept.', id: view.id, amount_usd: microToUsd(view.amount), max_redemptions: view.maxRedemptions, sybil_rules: view.sybilRules };
  });

  app.patch<{ Params: { id: string } }>('/api/admin/promo/:id', A('Enable or disable a promo code', 'operator', { body: z.object({ disabled: z.boolean() }).strict(), response: Ok }), async (req) => {
    const p = await auth(req, 'operator');
    if (!d.promo) throw Errors.notImplemented();
    const b = parseBody(z.object({ disabled: z.boolean() }).strict(), req.body);
    await d.promo.setDisabled(p.adminId, req.params.id, b.disabled);
    return { ok: true as const };
  });

  // ---------------------------------------------------------------- pause switches
  app.get('/api/admin/pauses', A('Kill switches and their state', 'viewer'), async (req) => {
    await auth(req, 'viewer');
    if (!d.pauses) throw Errors.notImplemented();
    d.pauses.invalidate();
    return d.pauses.all();
  });

  app.put<{ Params: { name: string } }>('/api/admin/pauses/:name', A('Flip a kill switch (audited, effective within seconds)', 'operator', { body: pauseBody, response: Ok }), async (req) => {
    const p = await auth(req, 'operator');
    if (!(req.params.name in PAUSE_SWITCHES)) throw Errors.notFound('Unknown switch');
    const name = req.params.name as PauseName;
    const b = parseBody(pauseBody, req.body);
    await d.db.transaction(async (tx) => {
      await tx.insert(pauseSwitches).values({ name, paused: b.paused, reason: b.reason, updatedBy: p.adminId }).onConflictDoUpdate({ target: pauseSwitches.name, set: { paused: b.paused, reason: b.reason, updatedBy: p.adminId, updatedAt: new Date() } });
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: b.paused ? 'pause.on' : 'pause.off', target: name, diff: { reason: b.reason } });
    });
    d.pauses?.invalidate();
    return { ok: true as const };
  });

  // ---------------------------------------------------------------- audit log viewer (filters)
  app.get('/api/admin/audit/search', A('Search the audit log by action prefix / target', 'viewer', { query: auditQuery }), async (req) => {
    await auth(req, 'viewer');
    const q = parseBody(auditQuery, req.query);
    const rows = await d.admin.auditSearch({ limit: q.limit, before: q.before ? BigInt(q.before) : undefined, action: q.action, target: q.target });
    return {
      data: rows.map((r) => ({ id: r.id.toString(), actor: r.actor, actor_id: r.actorId, action: r.action, target: r.target, diff: r.diff, created_at: r.createdAt })),
      next_before: rows.length === q.limit ? rows[rows.length - 1]!.id.toString() : null,
    };
  });
}
