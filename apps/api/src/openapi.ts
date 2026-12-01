import { z } from 'zod';
import type { AdminRole } from '@gw/auth';

/** Per-route documentation; the zod schemas are the same ones the handlers parse with. */
export interface OpDoc {
  summary: string;
  tags: string[];
  auth: 'public' | 'session' | 'admin';
  role?: AdminRole;
  body?: z.ZodType;
  query?: z.ZodType;
  response?: z.ZodType;
  /** Non-JSON success body (e.g. CSV export). */
  produces?: string[];
  status?: number;
}

/** Route option carrying the doc: `app.get(url, doc({...}), handler)`. */
export const doc = (d: OpDoc) => ({ config: { openapi: d } });

interface Collected {
  method: string;
  url: string;
  doc: OpDoc | undefined;
}

const errorSchema = z.object({ error: z.object({ message: z.string(), type: z.string(), param: z.string().nullable(), code: z.string().nullable() }) });

const toSchema = (s: z.ZodType, io: 'input' | 'output') => {
  const { $schema: _drop, ...rest } = z.toJSONSchema(s, { io, target: 'draft-2020-12', unrepresentable: 'any' }) as Record<string, unknown>;
  return rest;
};

/** Collects routes (Fastify onRoute) and renders an OpenAPI 3.1 document from their zod schemas. */
export class OpenApiRegistry {
  readonly routes: Collected[] = [];

  collect(r: { method: string | string[]; url: string; config?: unknown }): void {
    const methods = (Array.isArray(r.method) ? r.method : [r.method]).filter((m) => m !== 'HEAD' && m !== 'OPTIONS');
    const d = (r.config as { openapi?: OpDoc } | undefined)?.openapi;
    for (const m of methods) this.routes.push({ method: m.toLowerCase(), url: r.url, doc: d });
  }

  /** /api routes without documentation (the test suite requires this to be empty). */
  undocumented(): string[] {
    return this.routes.filter((r) => r.url.startsWith('/api/') && !r.doc).map((r) => `${r.method.toUpperCase()} ${r.url}`);
  }

  build(info: { title: string; version: string }): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const r of this.routes) {
      if (!r.doc || !r.url.startsWith('/api/')) continue;
      const d = r.doc;
      const path = r.url.replace(/:(\w+)/g, '{$1}');
      const params: unknown[] = [...r.url.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
      if (d.query) {
        const qs = toSchema(d.query, 'input') as { properties?: Record<string, unknown>; required?: string[] };
        for (const [name, schema] of Object.entries(qs.properties ?? {})) params.push({ name, in: 'query', required: qs.required?.includes(name) ?? false, schema });
      }
      const ok = String(d.status ?? 200);
      const content: Record<string, unknown> = { 'application/json': { schema: d.response ? toSchema(d.response, 'output') : { type: 'object' } } };
      for (const p of d.produces ?? []) content[p] = { schema: { type: 'string' } };
      const op: Record<string, unknown> = {
        summary: d.summary,
        tags: d.tags,
        operationId: `${r.method}_${path.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
        ...(params.length ? { parameters: params } : {}),
        ...(d.body ? { requestBody: { required: true, content: { 'application/json': { schema: toSchema(d.body, 'input') } } } } : {}),
        security: d.auth === 'public' ? [] : d.auth === 'session' ? [{ session: [] }] : [{ adminSession: [] }],
        ...(d.role ? { 'x-min-admin-role': d.role } : {}),
        responses: {
          [ok]: { description: 'OK', content },
          default: { description: 'Error (OpenAI-compatible envelope)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      };
      (paths[path] ??= {})[r.method] = op;
    }
    return {
      openapi: '3.1.0',
      info: { ...info, description: 'Console API. Money is always a decimal USD string with 6 decimals (micro-USD precision); never a float.' },
      paths,
      components: {
        schemas: { Error: toSchema(errorSchema, 'output') },
        securitySchemes: {
          session: { type: 'apiKey', in: 'cookie', name: '__Host-gw_session', description: 'SIWE session cookie (POST /api/auth/verify)' },
          adminSession: { type: 'apiKey', in: 'cookie', name: '__Host-gw_admin', description: 'Admin session: allow-listed wallet + TOTP' },
        },
      },
    };
  }
}
