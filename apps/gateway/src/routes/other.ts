import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { modelAllowed } from '@gw/auth';
import { estimateChat, estimateEmbeddings } from '@gw/pricing';
import { previewOf, scrubEmbeddings } from '@gw/privacy';
import { AppError, chatRequest, droppedKeys, embeddingsRequest, Errors, microToUsd } from '@gw/shared';
import type { GatewayDeps } from '../deps.ts';
import { attempt, enforceRateLimits, holdFor, planRoutes, receiptHeaders, settleCall, targetFor, type CallCtx } from '../pipeline.ts';
import { prepareChat } from './chat.ts';

export async function listModels(d: GatewayDeps, req: FastifyRequest) {
  // no principal = anonymous visitor: the full public catalog (the same data /api/status publishes)
  const p = req.principal;
  const models = [...(await d.catalog.models()).values()]
    .filter((m) => (!p ? true : p.kind === 'trial' ? m.freeTrial : p.kind === 'anon' ? true : modelAllowed(m.id, p.key.allowedModels)))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    object: 'list',
    data: models.map((m) => ({
      id: m.id,
      object: 'model',
      created: Math.floor(m.createdAt.getTime() / 1000),
      owned_by: m.maker,
      kind: m.kind,
      context_window: m.context,
      max_output_tokens: m.maxOutput,
      capabilities: { vision: m.vision, tools: m.tools, sealed: m.sealed, free_trial: m.freeTrial },
      pricing: { version: m.price.version, input_per_1m_usd: microToUsd(m.price.inPer1m), output_per_1m_usd: microToUsd(m.price.outPer1m), per_unit_usd: microToUsd(m.price.unitPrice) },
    })),
  };
}

export async function handleEmbeddings(d: GatewayDeps, request: FastifyRequest, reply: FastifyReply) {
  const p = request.principal!;
  const parsed = embeddingsRequest.safeParse(request.body);
  if (!parsed.success) throw Errors.badRequest(parsed.error.issues[0]?.message ?? 'invalid request');
  const req = parsed.data;
  const model = await d.catalog.get(req.model);
  if (!model || model.kind !== 'embedding') throw new AppError({ status: 404, type: 'not_found_error', message: `The model '${req.model.slice(0, 128)}' does not exist or you do not have access to it.`, code: 'model_not_found', param: 'model' });
  if (p.kind === 'trial' && !model.freeTrial) throw new AppError({ status: 403, type: 'permission_error', message: 'This model is not part of the free trial.', code: 'trial_model_not_allowed' });
  if (p.kind === 'key' && !modelAllowed(model.id, p.key.allowedModels)) throw d.keys.modelDenied();
  const est = estimateEmbeddings(req, model, await d.margins.get(model.id));
  await enforceRateLimits(d, p, reply, est.inputWithMargin);
  const routes = (await planRoutes(d, model, { inputTokens: est.inputWithMargin, outputTokens: 0 })).filter((r) => d.adapters.get(r.kind)?.embeddings);
  if (!routes.length) throw new AppError({ status: 503, type: 'service_unavailable', message: 'No provider serves embeddings for this model', code: 'no_route' });

  const callId = randomUUID();
  const holdId = await holdFor(d, p, callId, model, est.holdMicro);
  const ctx: CallCtx = { callId, created: Math.floor(Date.now() / 1000), model, principal: p, held: holdId ? est.holdMicro : 0n, holdId, inputEstimate: est.inputTokens };
  const ac = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) ac.abort();
  });
  let res;
  try {
    res = await attempt(d, routes, ac.signal, (r, t) => d.adapters.get(r.kind)!.embeddings!(req, t, ac.signal));
  } catch (e) {
    await settleCall(d, ctx, undefined, 0, 0, 'failed_free');
    throw e;
  }
  const receipt = await settleCall(d, ctx, res.route, res.value.usage.prompt_tokens, 0, 'ok');
  const h = receiptHeaders(d.brand);
  void reply.header(h.held, receipt.held_usd).header(h.charged, receipt.charged_usd).header(h.callId, callId);
  if (receipt.anon_change) void reply.header('x-anon-change-signatures', receipt.anon_change.join(','));
  return scrubEmbeddings(res.value, model.id);
}

/**
 * POST /v1/outgoing: shows EXACTLY what would be sent upstream for this chat request (after the allow-list,
 * PII redaction and pooled-key substitution). Nothing is sent and nothing is charged.
 */
export async function outgoingPreview(d: GatewayDeps, request: FastifyRequest, reply: FastifyReply) {
  const p = request.principal!;
  await enforceRateLimits(d, p, reply, 0);
  const { req, model } = await prepareChat(d, p, request.body);
  const est = estimateChat(req, model, await d.margins.get(model.id), p.kind === 'trial' ? { maxOutputCap: d.trial.cfg.maxOutputTokens } : {});
  const routes = await planRoutes(d, model, { inputTokens: est.inputWithMargin, outputTokens: est.maxOutput });
  for (const r of routes) {
    const t = targetFor(d, r);
    if (!t) continue;
    const upstream = { ...req, max_tokens: est.maxOutput };
    delete upstream.max_completion_tokens;
    const prepared = d.adapters.get(r.kind)!.prepareChat(upstream, t);
    return {
      ...previewOf(prepared, { provider: r.providerId, droppedFields: droppedKeys(request.body, chatRequest), redacted: p.kind === 'key' && p.key.piiRedaction }),
      would_hold_usd: microToUsd(est.holdMicro),
      charged_usd: '0.000000',
    };
  }
  throw new AppError({ status: 503, type: 'service_unavailable', message: 'No provider is currently available for this model', code: 'no_route' });
}

export function trialSession(d: GatewayDeps, reply: FastifyReply) {
  const token = d.trial.issue();
  void reply.setCookie('gw_trial', token, {
    httpOnly: true,
    secure: d.http.cookieSecure,
    // The web app lives on another origin than the gateway, so the trial cookie must be cross-site.
    sameSite: d.http.cookieSecure ? 'none' : 'lax',
    path: '/v1',
    maxAge: d.trial.cfg.cookieMaxAgeSec,
  });
  return { ok: true, limits: { prompts_per_day: d.trial.cfg.perTrialPerDay, max_output_tokens: d.trial.cfg.maxOutputTokens } };
}
