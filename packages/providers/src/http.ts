import { ProviderError, upstreamMessage, type PreparedRequest } from './types.ts';

/** fetch with a hard timeout; converts network errors and non-2xx into ProviderError. */
export async function send(p: PreparedRequest, signal: AbortSignal, timeoutMs = 600_000): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetch(p.url, {
      method: p.method,
      headers: p.headers,
      body: JSON.stringify(p.body),
      signal: AbortSignal.any([signal, timeout]),
      redirect: 'error',
    });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new ProviderError(0, 'Upstream provider unavailable');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => undefined);
    throw new ProviderError(res.status, upstreamMessage(body, res.status));
  }
  return res;
}

export interface SseEvent {
  event: string | undefined;
  data: string;
}

/** Minimal SSE parser over a fetch body. */
export async function* parseSse(body: ReadableStream<Uint8Array> | null): AsyncGenerator<SseEvent> {
  if (!body) return;
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + (buf[idx] === '\r' ? 4 : 2));
      let event: string | undefined;
      const data: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (data.length) yield { event, data: data.join('\n') };
    }
  }
}
