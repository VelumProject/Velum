import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { modelAllowed } from '@gw/auth';
import { estimateChat, rawTokens, type ModelInfo } from '@gw/pricing';
import { scrubChatResponse, scrubChunk } from '@gw/privacy';
import type { RouteCandidate } from '@gw/router';
import { AppError, chatRequest, Errors, microToUsd, type ChatChunk, type ChatRequest, type Usage } from '@gw/shared';
import type { GatewayDeps, Principal } from '../deps.ts';
import { attempt, enforceRateLimits, holdFor, planRoutes, receiptHeaders, settleCall, type CallCtx, type Receipt } from '../pipeline.ts';

export function parseChat(body: unknown): ChatRequest {
  const r = chatRequest.safeParse(body);
  if (!r.success) {
    const i = r.error.issues[0];
    throw Errors.badRequest(i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'invalid request', i?.path.join('.') || undefined);
  }
  return r.data;
}

const modelNotFound = (id: string) => new AppError({ status: 404, type: 'not_found_error', message: `The model '${id.slice(0, 128)}' does not exist or you do not have access to it.`, code: 'model_not_found', param: 'model' });

/** Resolve + authorize the model and apply per-key privacy options. Shared with /v1/outgoing. */
export async function prepareChat(d: GatewayDeps, p: Principal, raw: unknown): Promise<{ req: ChatRequest; model: ModelInfo }> {
  let req = parseChat(raw);
  const model = await d.catalog.get(req.model);
  if (!model || model.kind !== 'chat') throw modelNotFound(req.model);
  if (p.kind === 'key' && !modelAllowed(model.id, p.key.allowedModels)) throw d.keys.modelDenied();
  if (p.kind === 'trial' && !model.freeTrial) throw new AppError({ status: 403, type: 'permission_error', message: 'This model is not part of the free trial. Connect a wallet to use it.', code: 'trial_model_not_allowed' });
  const hasImages = req.messages.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c.type === 'image_url'));
  if (hasImages && !model.vision) throw Errors.badRequest('This model does not accept images', 'messages');
  if (req.tools?.length && !model.tools) throw Errors.badRequest('This model does not support tools', 'tools');
  if (p.kind === 'key' && p.key.piiRedaction) req = await d.redactor.redactChat(req);
  return { req, model };
}

export async function handleChat(d: GatewayDeps, request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  const p = request.principal!;
  const { req, model } = await prepareChat(d, p, request.body);
  const est = estimateChat(req, model, await d.margins.get(model.id), p.kind === 'trial' ? { maxOutputCap: d.trial.cfg.maxOutputTokens } : {});
  await enforceRateLimits(d, p, reply, est.inputWithMargin + est.maxOutput);
  const routes = await planRoutes(d, model, { inputTokens: est.inputWithMargin, outputTokens: est.maxOutput });

  const callId = randomUUID();
  const holdId = await holdFor(d, p, callId, model, est.holdMicro);
  const ctx: CallCtx = { callId, created: Math.floor(Date.now() / 1000), model, principal: p, held: holdId ? est.holdMicro : 0n, holdId, inputEstimate: est.inputTokens };
  // Always send the held output budget as max_tokens: the provider enforces the ceiling we reserved for.
  const upstream: ChatRequest = { ...req, max_tokens: est.maxOutput };
  delete upstream.max_completion_tokens;

  // ServerResponse 'close' fires when the response finished OR the client went away; only the latter aborts.
  const ac = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) ac.abort();
  });

  return req.stream ? streamChat(d, reply, ctx, routes, upstream, ac, req.stream_options?.include_usage === true) : completeChat(d, reply, ctx, routes, upstream, ac);
}

async function completeChat(d: GatewayDeps, reply: FastifyReply, ctx: CallCtx, routes: RouteCandidate[], upstream: ChatRequest, ac: AbortController) {
  const h = receiptHeaders(d.brand);
  let res;
  try {
    res = await attempt(d, routes, ac.signal, (r, t) => d.adapters.get(r.kind)!.chat(upstream, t, ac.signal));
  } catch (e) {
    // Client went away or every route failed before producing anything.
    const status = ac.signal.aborted ? 'client_aborted' : 'failed_free';
    await settleCall(d, ctx, undefined, status === 'client_aborted' ? ctx.inputEstimate : 0, 0, status === 'client_aborted' ? 'client_aborted' : 'failed_free');
    throw e;
  }
  const u = res.value.usage;
  const receipt = await settleCall(d, ctx, res.route, u.prompt_tokens, u.completion_tokens, 'ok');
  void reply.header(h.held, receipt.held_usd).header(h.charged, receipt.charged_usd).header(h.callId, ctx.callId);
  if (receipt.anon_change) void reply.header('x-anon-change-signatures', receipt.anon_change.join(','));
  return scrubChatResponse(res.value, { callId: ctx.callId, model: ctx.model.id, created: ctx.created });
}

async function streamChat(d: GatewayDeps, reply: FastifyReply, ctx: CallCtx, routes: RouteCandidate[], upstream: ChatRequest, ac: AbortController, includeUsage: boolean) {
  const h = receiptHeaders(d.brand);
  let started: { route: RouteCandidate; value: { it: AsyncIterator<ChatChunk>; first: IteratorResult<ChatChunk> } };
  try {
    // "First byte" = first upstream chunk. Until we have it, failures may fall back to the next route.
    started = await attempt(d, routes, ac.signal, async (r, t) => {
      const it = (await d.adapters.get(r.kind)!.chatStream(upstream, t, ac.signal))[Symbol.asyncIterator]();
      return { it, first: await it.next() };
    });
  } catch (e) {
    const aborted = ac.signal.aborted;
    await settleCall(d, ctx, undefined, aborted ? ctx.inputEstimate : 0, 0, aborted ? 'client_aborted' : 'failed_free');
    throw e;
  }

  if (ctx.principal.kind === 'anon') ctx.principal.streaming = true; // this function settles on every exit path
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    [h.held]: microToUsd(ctx.held),
    [h.callId]: ctx.callId,
  });
  const ids = { callId: ctx.callId, model: ctx.model.id, created: ctx.created };
  const send = (s: string) => {
    if (!res.destroyed) res.write(s);
  };

  let delivered = '';
  let usage: Usage | undefined;
  let upstreamFailed = false;
  const handle = (chunk: ChatChunk) => {
    if (chunk.usage) usage = chunk.usage;
    const out = scrubChunk(chunk, ids);
    if (!out || ac.signal.aborted) return;
    for (const ch of out.choices) {
      delivered += ch.delta.content ?? '';
      delivered += ch.delta.refusal ?? '';
      for (const t of ch.delta.tool_calls ?? []) delivered += (t.function?.name ?? '') + (t.function?.arguments ?? '');
    }
    send(`data: ${JSON.stringify(out)}\n\n`);
  };

  try {
    let step = started.value.first;
    while (!step.done) {
      handle(step.value);
      if (ac.signal.aborted) break;
      step = await started.value.it.next();
    }
  } catch {
    if (!ac.signal.aborted) upstreamFailed = true;
  }

  const aborted = ac.signal.aborted;
  if (aborted) void started.value.it.return?.();
  // Any non-aborted stream that ended without usage is treated as an upstream failure (defensive).
  if (!aborted && usage === undefined) upstreamFailed = true;
  // Complete stream with provider usage -> bill exactly that. Otherwise bill input + only what was delivered.
  const complete = !aborted && !upstreamFailed && usage !== undefined;
  const tokIn = complete ? usage!.prompt_tokens : ctx.inputEstimate;
  const tokOut = complete ? usage!.completion_tokens : rawTokens(delivered);
  let receipt: Receipt | undefined;
  try {
    receipt = await settleCall(d, ctx, started.route, tokIn, tokOut, complete ? 'ok' : aborted ? 'client_aborted' : 'upstream_error');
  } catch (e) {
    d.logger.error({ err: e, callId: ctx.callId }, 'settlement failed');
  }

  if (!res.destroyed) {
    if (upstreamFailed) send(`data: ${JSON.stringify({ error: { message: 'Upstream stream interrupted. You were charged only for delivered tokens.', type: 'server_error', param: null, code: 'upstream_interrupted' } })}\n\n`);
    if (includeUsage && receipt) {
      send(`data: ${JSON.stringify({ id: `chatcmpl-${ctx.callId}`, object: 'chat.completion.chunk', created: ctx.created, model: ctx.model.id, choices: [], usage: { prompt_tokens: tokIn, completion_tokens: tokOut, total_tokens: tokIn + tokOut } })}\n\n`);
    }
    if (receipt) send(`: receipt ${JSON.stringify(receipt)}\n\n`);
    send('data: [DONE]\n\n');
    res.end();
  }
}
