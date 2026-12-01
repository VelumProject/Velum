import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { modelAllowed } from '@gw/auth';
import { jobRequest, type JobOwner } from '@gw/media';
import { AppError, Errors } from '@gw/shared';
import type { GatewayDeps, Principal } from '../deps.ts';
import { enforceRateLimits } from '../pipeline.ts';

export function ownerOf(d: GatewayDeps, p: Principal): JobOwner {
  if (p.kind === 'anon') throw Errors.badRequest('Anonymous credits work on chat and embeddings only (media jobs need an owner to download the result)');
  return p.kind === 'key' ? { kind: 'key', key: p.key } : { kind: 'trial', trialHash: d.trial.hashId(p.trialId) };
}

function media(d: GatewayDeps) {
  if (!d.media) throw Errors.notImplemented('Media jobs are not configured on this gateway');
  return d.media;
}

const idParam = (req: FastifyRequest) => {
  const r = z.uuid().safeParse((req.params as { id?: string }).id);
  if (!r.success) throw Errors.notFound('job not found');
  return r.data;
};

async function resolveMediaModel(d: GatewayDeps, p: Principal, modelId: string) {
  const model = await d.catalog.get(modelId);
  if (!model || !['image', 'video', 'audio'].includes(model.kind)) {
    throw new AppError({ status: 404, type: 'not_found_error', message: `The model '${modelId.slice(0, 128)}' does not exist or is not a media model.`, code: 'model_not_found', param: 'model' });
  }
  if (p.kind === 'key' && !modelAllowed(model.id, p.key.allowedModels)) throw d.keys.modelDenied();
  if (p.kind === 'trial' && !model.freeTrial) throw new AppError({ status: 403, type: 'permission_error', message: 'This model is not part of the free trial.', code: 'trial_model_not_allowed' });
  return model;
}

/** POST /v1/jobs: async media generation. Returns 202 + job; poll GET /v1/jobs/:id or use webhooks. */
export async function createJob(d: GatewayDeps, req: FastifyRequest, reply: FastifyReply) {
  const p = req.principal!;
  const parsed = jobRequest.safeParse(req.body);
  if (!parsed.success) throw Errors.badRequest(parsed.error.issues[0]?.message ?? 'invalid request', parsed.error.issues[0]?.path.join('.'));
  const model = await resolveMediaModel(d, p, parsed.data.model);
  await enforceRateLimits(d, p, reply, 0);
  const job = await media(d).create(ownerOf(d, p), model, parsed.data);
  void reply.status(202).header('location', `/v1/jobs/${job.id}`);
  return job;
}

export async function getJob(d: GatewayDeps, req: FastifyRequest) {
  return media(d).get(ownerOf(d, req.principal!), idParam(req));
}

export async function cancelJob(d: GatewayDeps, req: FastifyRequest) {
  return media(d).cancel(ownerOf(d, req.principal!), idParam(req));
}

/** GET /v1/jobs/:id/content: streams the result ONCE, then it is deleted. */
export async function jobContent(d: GatewayDeps, req: FastifyRequest, reply: FastifyReply) {
  const { data, mime } = await media(d).download(ownerOf(d, req.principal!), idParam(req));
  return reply.header('content-type', mime).header('cache-control', 'no-store').header('content-disposition', 'attachment').send(data);
}

const imagesRequest = z.object({
  model: z.string().min(1).max(128),
  prompt: z.string().min(1).max(32_000),
  n: z.number().int().min(1).max(4).optional(),
  size: z.enum(['256x256', '512x512', '1024x1024', '1024x1792', '1792x1024']).optional(),
  response_format: z.enum(['url', 'b64_json']).optional(),
});

/**
 * POST /v1/images/generations (OpenAI shape) = create a job + wait up to `mediaSyncTimeoutMs`.
 * b64_json consumes the one-time object immediately; `url` returns the one-time content URL.
 * If the job is still running at the deadline, answers 202 with the job so the client can poll.
 */
export async function imagesGenerations(d: GatewayDeps, req: FastifyRequest, reply: FastifyReply) {
  const p = req.principal!;
  const parsed = imagesRequest.safeParse(req.body);
  if (!parsed.success) throw Errors.badRequest(parsed.error.issues[0]?.message ?? 'invalid request', parsed.error.issues[0]?.path.join('.'));
  const model = await resolveMediaModel(d, p, parsed.data.model);
  if (model.kind !== 'image') throw Errors.badRequest('model is not an image model', 'model');
  await enforceRateLimits(d, p, reply, 0);
  const owner = ownerOf(d, p);
  const m = media(d);
  const created = await m.create(owner, model, { model: model.id, prompt: parsed.data.prompt, n: parsed.data.n, size: parsed.data.size });
  const job = await m.waitFor(owner, created.id, d.mediaSyncTimeoutMs ?? 60_000);
  if (job.status === 'failed' || job.status === 'canceled') {
    throw new AppError({ status: 502, type: 'server_error', message: `Image generation failed: ${job.error ?? 'unknown error'}. You were not charged.`, code: 'job_failed' });
  }
  if (job.status !== 'succeeded') {
    void reply.status(202).header('location', `/v1/jobs/${job.id}`);
    return job;
  }
  void reply.header('x-job-id', job.id);
  if (parsed.data.response_format === 'b64_json') {
    const { data } = await m.download(owner, job.id);
    return { created: job.created_at, data: [{ b64_json: data.toString('base64') }] };
  }
  return { created: job.created_at, data: [{ url: `/v1/jobs/${job.id}/content` }] };
}
