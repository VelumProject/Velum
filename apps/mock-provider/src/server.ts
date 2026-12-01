import { createHash, type KeyObject } from 'node:crypto';
import { signReport } from '@gw/providers';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from 'node:http';
import { countTokens } from 'gpt-tokenizer';

/**
 * Deterministic OpenAI-compatible upstream used by tests and docker compose.
 * Same input -> same output and the same usage numbers, so billing tests are exact.
 * Upstream model name suffixes trigger behaviours:
 *   -fail-500 / -fail-429   fail before the first byte
 *   -slow                   2 s before responding
 *   -slowstream             64 chunks, 40 ms apart (client-disconnect tests)
 *   -overbill               reports 20x the real prompt tokens (forces an overage)
 *   -dropmid                streams 3 chunks then kills the connection (mid-stream upstream failure)
 */
export function mockCompletionText(messages: unknown, maxTokens: number, cap = 32): string {
  const seed = createHash('sha256').update(JSON.stringify(messages)).digest('hex');
  const words = Array.from({ length: Math.max(1, Math.min(maxTokens, cap)) }, (_, i) => `w${seed.slice(i % 60, (i % 60) + 4)}`);
  return words.join(' ');
}

/** Prompt tokens: o200k count of every text part + 3 per message (never more than the gateway's estimate). */
export function mockPromptTokens(messages: unknown): number {
  if (!Array.isArray(messages)) return 1;
  let n = 0;
  for (const m of messages as Array<{ content?: unknown }>) {
    n += 3;
    if (typeof m.content === 'string') n += countTokens(m.content);
    else if (Array.isArray(m.content)) for (const p of m.content as Array<{ type?: string; text?: string }>) if (p.type === 'text' && p.text) n += countTokens(p.text);
  }
  return Math.max(1, n);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

export interface MockOptions {
  /** Test hook: observe exactly what the gateway sent upstream (headers + body). */
  onRequest?: (r: { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }) => void;
  /** Serve GET /v1/attestation as a mock TEE host. `mode` lets tests break it on purpose. */
  attestation?: { privateKey: KeyObject; measurement: string; platform?: string; enclavePublicKey?: string; mode?: () => 'down' | 'bad_sig' | undefined };
}

const MEDIA_MIME = { image: 'image/png', video: 'video/mp4', audio: 'audio/mpeg' } as const;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Deterministic "media" bytes for a prompt (PNG signature + hash), so tests can verify the round-trip. */
export function mockMediaBytes(prompt: string): Buffer {
  const h = createHash('sha256').update(prompt).digest();
  return Buffer.concat([PNG_SIG, h, h, h, h]);
}

interface MediaJob {
  model: string;
  kind: keyof typeof MEDIA_MIME;
  prompt: string;
  units: number;
  polls: number;
}

/**
 * Async media host (generic create -> poll -> fetch protocol). Model suffixes:
 *   -flaky  first create per prompt answers 503     -fail  job ends failed
 *   -slow   needs 4 polls                           -hang  never finishes
 *   -lost   first poll answers 404 (host lost the job)
 */
export function createMockProvider(opts: MockOptions = {}): Server {
  const media = new Map<string, MediaJob>();
  const flakySeen = new Set<string>();
  const lostSeen = new Set<string>();
  let nextId = 1;
  return createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    try {
      if (req.method === 'POST' && path === '/v1/media/jobs') {
        const body = await readJson(req);
        opts.onRequest?.({ path, headers: req.headers, body });
        const model = String(body.model ?? '');
        const prompt = String(body.prompt ?? '');
        if (model.endsWith('-flaky') && !flakySeen.has(prompt)) {
          flakySeen.add(prompt);
          return json(503, { error: { message: 'busy' } });
        }
        const kind = (['image', 'video', 'audio'].includes(String(body.kind)) ? body.kind : 'image') as MediaJob['kind'];
        const p = (body.params ?? {}) as { n?: number; duration_seconds?: number };
        const units = kind === 'image' ? (p.n ?? 1) : (p.duration_seconds ?? 5);
        const id = `mj_${nextId++}`;
        media.set(id, { model, kind, prompt, units, polls: 0 });
        return json(200, { id });
      }
      const m = /^\/v1\/media\/jobs\/([\w-]+)(\/output)?$/.exec(path);
      if (req.method === 'GET' && m) {
        const job = media.get(m[1]!);
        if (!job) return json(404, { error: { message: 'no such job' } });
        if (m[2]) {
          return res.writeHead(200, { 'content-type': MEDIA_MIME[job.kind] }).end(mockMediaBytes(job.prompt));
        }
        job.polls++;
        if (job.model.endsWith('-lost') && !lostSeen.has(job.prompt)) {
          lostSeen.add(job.prompt);
          media.delete(m[1]!);
          return json(404, { error: { message: 'no such job' } });
        }
        if (job.model.endsWith('-hang')) return json(200, { status: 'running', progress: 10 });
        const need = job.model.endsWith('-slow') ? 4 : 2;
        if (job.polls < need) return json(200, { status: 'running', progress: Math.round((100 * job.polls) / need) });
        if (job.model.endsWith('-fail')) return json(200, { status: 'failed', progress: 100, error: 'content policy' });
        return json(200, { status: 'succeeded', progress: 100, units: job.units, mime: MEDIA_MIME[job.kind] });
      }
      if (req.method === 'GET' && path === '/healthz') return json(200, { status: 'ok' });
      if (req.method === 'GET' && path === '/v1/attestation' && opts.attestation) {
        // Mock TEE: signs (platform, measurement, enclave key, caller's nonce) with the dev attestation root.
        const a = opts.attestation;
        const mode = a.mode?.();
        if (mode === 'down') return json(503, { error: { message: 'attestation service unavailable' } });
        const nonce = new URL(req.url ?? '/', 'http://x').searchParams.get('nonce') ?? '';
        const r = signReport(a.privateKey, { platform: a.platform ?? 'mock-tee', measurement: a.measurement, enclave_public_key: a.enclavePublicKey ?? 'bW9jay1lbmNsYXZlLWtleQ==', nonce, issued_at: Math.floor(Date.now() / 1000) });
        return json(200, mode === 'bad_sig' ? { ...r, measurement: `${a.measurement.slice(0, -2)}00` } : r);
      }
      if (req.method === 'GET' && path === '/v1/models') {
        return json(200, { object: 'list', data: ['chat-small', 'chat-large', 'embed', 'image'].map((id) => ({ id, object: 'model', owned_by: 'mock' })) });
      }
      if (req.method === 'POST' && path === '/v1/chat/completions') {
        const body = await readJson(req);
        opts.onRequest?.({ path, headers: req.headers, body });
        const model = String(body.model ?? 'chat-small');
        if (model.endsWith('-fail-500')) return json(500, { error: { message: 'upstream exploded', type: 'server_error' } });
        if (model.endsWith('-fail-429')) return json(429, { error: { message: 'slow down', type: 'rate_limit_error' } });
        if (model.endsWith('-fail-400')) return json(400, { error: { message: 'bad thing in request', type: 'invalid_request_error' } });
        if (model.endsWith('-slow')) await new Promise((r) => setTimeout(r, 2000));
        const maxTokens = Number(body.max_tokens ?? 16);
        const slow = model.endsWith('-slowstream');
        const text = mockCompletionText(body.messages, maxTokens, slow ? 64 : 32);
        let promptTokens = mockPromptTokens(body.messages);
        if (model.endsWith('-overbill')) promptTokens *= 20;
        const completionTokens = text.split(' ').length;
        const id = `chatcmpl-mock-${createHash('sha1').update(text).digest('hex').slice(0, 12)}`;
        const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'x-mock-fingerprint': 'should-be-stripped' });
          res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, system_fingerprint: 'fp_mock', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
          let i = 0;
          for (const w of text.split(' ')) {
            if (res.destroyed) return;
            if (model.endsWith('-dropmid')) {
              if (++i > 3) return res.destroy();
              await new Promise((r) => setTimeout(r, 30)); // let chunks flush before the drop
            }
            res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, system_fingerprint: 'fp_mock', choices: [{ index: 0, delta: { content: `${w} ` }, finish_reason: null }] })}\n\n`);
            if (slow) await new Promise((r) => setTimeout(r, 40));
          }
          res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\n`);
          if ((body.stream_options as { include_usage?: boolean } | undefined)?.include_usage) {
            res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [], usage })}\n\n`);
          }
          return res.end('data: [DONE]\n\n');
        }
        return json(200, {
          id,
          object: 'chat.completion',
          created: 0,
          model,
          system_fingerprint: 'fp_mock_should_be_stripped',
          service_tier: 'mock-tier',
          choices: [{ index: 0, message: { role: 'assistant', content: text, annotations: [] }, finish_reason: 'length', logprobs: null }],
          usage: { ...usage, prompt_tokens_details: { cached_tokens: 0 } },
        });
      }
      if (req.method === 'POST' && path === '/v1/embeddings') {
        const body = await readJson(req);
        opts.onRequest?.({ path, headers: req.headers, body });
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        const data = inputs.map((inp, index) => {
          const h = createHash('sha256').update(String(inp)).digest();
          return { object: 'embedding', index, embedding: Array.from({ length: 8 }, (_, i) => (h[i]! - 128) / 128) };
        });
        const tokens = inputs.reduce((s: number, i) => s + Math.max(1, countTokens(String(i))), 0);
        return json(200, { object: 'list', model: body.model, data, usage: { prompt_tokens: tokens, total_tokens: tokens } });
      }
      return json(404, { error: { message: 'not found', type: 'invalid_request_error' } });
    } catch {
      return json(400, { error: { message: 'bad request', type: 'invalid_request_error' } });
    }
  });
}
