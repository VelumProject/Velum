import { send } from './http.ts';
import { ProviderError, type PreparedRequest, type UpstreamTarget } from './types.ts';

export type MediaKind = 'image' | 'video' | 'audio';

/** Allow-listed media request as it leaves the gateway (no user identifiers). */
export interface MediaRequest {
  kind: MediaKind;
  prompt: string;
  params: {
    n?: number | undefined;
    size?: string | undefined;
    duration_seconds?: number | undefined;
    voice?: string | undefined;
    format?: string | undefined;
  };
}

export interface MediaStatus {
  state: 'queued' | 'running' | 'succeeded' | 'failed';
  progress: number;
  /** Billable units actually produced (images, seconds...). */
  units?: number;
  mime?: string;
  error?: string;
}

/** Asynchronous media host: create -> poll -> fetch. */
export interface MediaAdapter {
  prepareCreate(req: MediaRequest, t: UpstreamTarget): PreparedRequest;
  create(req: MediaRequest, t: UpstreamTarget, signal: AbortSignal): Promise<{ ref: string }>;
  poll(ref: string, t: UpstreamTarget, signal: AbortSignal): Promise<MediaStatus>;
  fetchOutput(ref: string, t: UpstreamTarget, signal: AbortSignal, maxBytes?: number): Promise<{ data: Buffer; mime: string }>;
}

const MAX_OUTPUT = 200 * 1024 * 1024;

/**
 * Generic async host protocol (also implemented by the mock provider):
 *   POST {base}/media/jobs {model, kind, prompt, params} -> {id}
 *   GET  {base}/media/jobs/{id}         -> {status, progress, units?, mime?, error?}
 *   GET  {base}/media/jobs/{id}/output  -> bytes
 * Real hosts with a different API get their own adapter implementing MediaAdapter.
 */
export class AsyncMediaAdapter implements MediaAdapter {
  #url(t: UpstreamTarget, path: string) {
    return `${t.baseUrl.replace(/\/$/, '')}${path}`;
  }
  #headers(t: UpstreamTarget): Record<string, string> {
    return { 'content-type': 'application/json', ...(t.apiKey ? { authorization: `Bearer ${t.apiKey}` } : {}) };
  }

  prepareCreate(req: MediaRequest, t: UpstreamTarget): PreparedRequest {
    const params = Object.fromEntries(Object.entries(req.params).filter(([, v]) => v !== undefined));
    return { method: 'POST', url: this.#url(t, '/media/jobs'), headers: this.#headers(t), body: { model: t.upstreamModel, kind: req.kind, prompt: req.prompt, params } };
  }

  async create(req: MediaRequest, t: UpstreamTarget, signal: AbortSignal): Promise<{ ref: string }> {
    const res = await send(this.prepareCreate(req, t), signal, 60_000);
    const j = (await res.json()) as { id?: unknown };
    if (typeof j.id !== 'string' || !j.id) throw new ProviderError(502, 'Upstream returned no job id', false);
    return { ref: j.id };
  }

  async poll(ref: string, t: UpstreamTarget, signal: AbortSignal): Promise<MediaStatus> {
    const res = await fetch(this.#url(t, `/media/jobs/${encodeURIComponent(ref)}`), { headers: this.#headers(t), signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: 'error' }).catch(() => {
      if (signal.aborted) throw signal.reason;
      throw new ProviderError(0, 'Upstream provider unavailable');
    });
    // 404 = the upstream lost the job; the runner clears its ref and starts over.
    if (!res.ok) throw new ProviderError(res.status, res.status === 404 ? 'Upstream job not found' : 'Upstream provider unavailable');
    const j = (await res.json()) as Record<string, unknown>;
    const state = j.status;
    if (state !== 'queued' && state !== 'running' && state !== 'succeeded' && state !== 'failed') throw new ProviderError(502, 'Upstream returned an unknown job status', false);
    return {
      state,
      progress: Math.max(0, Math.min(100, Number(j.progress ?? 0) || 0)),
      ...(typeof j.units === 'number' ? { units: j.units } : {}),
      ...(typeof j.mime === 'string' ? { mime: j.mime } : {}),
      ...(typeof j.error === 'string' ? { error: j.error.slice(0, 300) } : {}),
    };
  }

  async fetchOutput(ref: string, t: UpstreamTarget, signal: AbortSignal, maxBytes = MAX_OUTPUT): Promise<{ data: Buffer; mime: string }> {
    const res = await fetch(this.#url(t, `/media/jobs/${encodeURIComponent(ref)}/output`), { headers: this.#headers(t), signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]), redirect: 'error' }).catch(() => {
      if (signal.aborted) throw signal.reason;
      throw new ProviderError(0, 'Upstream provider unavailable');
    });
    if (!res.ok) throw new ProviderError(res.status, 'Upstream output unavailable');
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > maxBytes) throw new ProviderError(502, 'Upstream output too large', false);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += c.length;
      if (total > maxBytes) throw new ProviderError(502, 'Upstream output too large', false);
      chunks.push(Buffer.from(c));
    }
    return { data: Buffer.concat(chunks), mime: (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]! };
  }
}
