import type { FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { writeAudit, type AdminRole } from '@gw/auth';
import { siteSettings } from '@gw/db';
import type { ApiApp, ApiDeps } from '../deps.ts';
import { doc } from '../openapi.ts';
import { cookieNames, parseBody } from '../http.ts';

/**
 * The platform token's public listing info (contract address, chain, explorer), set by an owner from /admin.
 * Shown on the website; independent of the contract registry the indexer uses (chains.contracts).
 */
const KEY = 'token';
const tokenBody = z
  .object({
    address: z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x-prefixed 20-byte address'),
    chain_id: z.number().int().positive(),
    chain_name: z.string().trim().min(1).max(64),
    explorer_url: z.url().refine((u) => u.startsWith('https://'), 'must be https').optional(),
    dex_url: z.url().refine((u) => u.startsWith('https://'), 'must be https').optional(),
  })
  .strict();
export type TokenInfo = z.infer<typeof tokenBody>;

export function registerTokenRoutes(app: ApiApp, d: ApiDeps): void {
  const names = cookieNames(d.http.cookieSecure);
  const auth = (req: FastifyRequest, min: AdminRole) => d.admin.authenticate(req.cookies[names.admin], min);
  const read = async (): Promise<TokenInfo | null> => {
    const [row] = await d.db.select().from(siteSettings).where(eq(siteSettings.key, KEY));
    return (row?.value as TokenInfo | undefined) ?? null;
  };

  app.get('/api/token', doc({ summary: 'Platform token listing info (contract address, chain, explorer)', tags: ['transparency'], auth: 'public' }), async (_req, reply) => {
    void reply.header('cache-control', 'public, max-age=30');
    return { token: await read() };
  });

  /**
   * Server-rendered HTML fragment with the token CA, for crawlers and readers without JavaScript. The web server
   * includes it into the page HTML (Caddy templates); the React app replaces it as soon as it mounts.
   */
  app.get('/api/token/snippet', doc({ summary: 'Token CA as a small HTML fragment (no-JS readers)', tags: ['transparency'], auth: 'public' }), async (_req, reply) => {
    const t = await read();
    void reply.header('cache-control', 'public, max-age=30').type('text/html; charset=utf-8');
    if (!t) return '';
    const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const explorer = t.explorer_url ? `${t.explorer_url.replace(/\/$/, '')}/token/${t.address}` : undefined;
    return [
      `<p class="ssr-ca">Token contract (CA) on ${esc(t.chain_name)} (chain ${t.chain_id}): <code>${esc(t.address)}</code>`,
      explorer ? ` · <a href="${esc(explorer)}" rel="noopener">view on explorer</a>` : '',
      t.dex_url ? ` · <a href="${esc(t.dex_url)}" rel="noopener">buy</a>` : '',
      '</p>',
    ].join('');
  });

  app.get('/api/admin/token', doc({ summary: 'Token listing info (admin view)', tags: ['admin'], auth: 'admin', role: 'viewer' }), async (req) => {
    await auth(req, 'viewer');
    return { token: await read() };
  });

  app.put('/api/admin/token', doc({ summary: 'Set the token contract address and chain (owner, audited)', tags: ['admin'], auth: 'admin', role: 'owner', body: tokenBody }), async (req) => {
    const p = await auth(req, 'owner');
    const value = parseBody(tokenBody, req.body);
    const before = await read();
    await d.db.transaction(async (tx) => {
      await tx
        .insert(siteSettings)
        .values({ key: KEY, value, updatedBy: p.adminId })
        .onConflictDoUpdate({ target: siteSettings.key, set: { value, updatedBy: p.adminId, updatedAt: new Date() } });
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: 'token.update', target: KEY, diff: { before, after: value } });
    });
    return { token: value };
  });

  app.delete('/api/admin/token', doc({ summary: 'Remove the token listing info (owner, audited)', tags: ['admin'], auth: 'admin', role: 'owner' }), async (req) => {
    const p = await auth(req, 'owner');
    const before = await read();
    await d.db.transaction(async (tx) => {
      await tx.delete(siteSettings).where(eq(siteSettings.key, KEY));
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: 'token.clear', target: KEY, diff: { before } });
    });
    return { token: null };
  });
}
