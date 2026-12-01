import { createServer, type Server } from 'node:http';
import type { Registry } from 'prom-client';

export type ReadinessCheck = () => Promise<void>;

export class Readiness {
  readonly #checks = new Map<string, ReadinessCheck>();
  add(name: string, check: ReadinessCheck): this {
    this.#checks.set(name, check);
    return this;
  }
  async run(timeoutMs = 2000): Promise<{ ok: boolean; checks: Record<string, 'ok' | 'fail'> }> {
    const entries = [...this.#checks.entries()];
    const results = await Promise.all(
      entries.map(async ([name, fn]) => {
        try {
          await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))]);
          return [name, 'ok'] as const;
        } catch {
          return [name, 'fail'] as const;
        }
      }),
    );
    const checks = Object.fromEntries(results);
    return { ok: results.every(([, r]) => r === 'ok'), checks };
  }
}

/** Internal-only HTTP server: /healthz (liveness), /readyz (dependencies), /metrics (Prometheus). */
export function startOpsServer(opts: { port: number; host?: string; registry: Registry; readiness: Readiness }): Promise<Server> {
  const server = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    try {
      if (path === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      } else if (path === '/readyz') {
        const r = await opts.readiness.run();
        res.writeHead(r.ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(r));
      } else if (path === '/metrics') {
        const body = await opts.registry.metrics();
        res.writeHead(200, { 'content-type': opts.registry.contentType }).end(body);
      } else {
        res.writeHead(404).end();
      }
    } catch {
      res.writeHead(500).end();
    }
  });
  return new Promise((resolve) => server.listen(opts.port, opts.host ?? '0.0.0.0', () => resolve(server)));
}
