import { and, eq, sql } from 'drizzle-orm';
import {
  accounts,
  anonKeys,
  assets,
  auditLog,
  chains,
  modelCatalog,
  modelPrices,
  providerRoutes,
  providers,
  type Db,
} from '@gw/db';
import { AnonCredits } from '@gw/anon';
import { AdminService } from '@gw/auth';
import type { Deployment } from '@gw/chain';
import { seal, type Hmacer, type Kms } from '@gw/crypto';
import { Ledger } from '@gw/ledger';
import { usdToMicro } from '@gw/shared';

/** Anvil's well-known dev account #0 (public test key, never used outside local chains). */
export const DEMO_ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

export interface SeedOptions {
  kms: Kms;
  hmac: Hmacer;
  mockProviderUrl: string;
  chainRpc: { a: string; b: string };
  demo?: boolean;
  /** Allow-listed admin wallets (from ADMIN_BOOTSTRAP). Existing admins are never changed. */
  admins?: Array<{ address: string; role: 'owner' | 'operator' | 'viewer' }>;
  /** Contract registries from contracts/deployments/*.json (Deploy.s.sol output). */
  deployments?: Deployment[];
  /** Create the default anonymous-credit issuer key if none exists (default true). */
  anonKey?: boolean;
  /**
   * 'demo' (default): local chains, mock models/providers, demo account — for development and the e2e stack.
   * 'production': no mock models, providers or routes and no local chains; chains come from `chains`.
   */
  profile?: 'demo' | 'production';
  /** Production chains (e.g. from env CHAINS). Ignored in the demo profile. */
  chains?: Array<{ chainId: number; name: string; rpcUrls: string[]; confirmations: number; blockTimeMs: number }>;
  /** Provider ids that have pooled keys configured (PROVIDER_KEYS): their models are enabled in production. */
  keyedProviders?: string[];
  /**
   * A self-hosted OpenAI-compatible model server (e.g. Ollama) registered as provider 'local'.
   * Its model is the free-trial model; enabled once 'local' has a (placeholder) pooled key.
   */
  /** Gemini endpoint (default AI Studio v1beta; Vertex AI express keys use https://aiplatform.googleapis.com/v1/publishers/google). */
  googleBaseUrl?: string;
  localLlm?: { baseUrl: string; upstreamModel: string; id: string; name: string; maker: string; context: number; maxOutput: number };
  /** An embedding model served by the same self-hosted server (provider 'local'). */
  localEmbed?: { upstreamModel: string; id: string; name: string; maker: string; context: number };
}

/** Idempotent: safe to run on every deploy / `docker compose up`. */
export async function seed(db: Db, opts: SeedOptions): Promise<{ demoAccountId?: string }> {
  const ledger = new Ledger(db);
  await ledger.ensureSystemAccounts();
  const prod = opts.profile === 'production';

  if (prod) {
    if (opts.chains?.length) {
      await db
        .insert(chains)
        .values(opts.chains)
        .onConflictDoUpdate({ target: chains.chainId, set: { rpcUrls: sql`excluded.rpc_urls`, name: sql`excluded.name` } });
    }
  } else {
    await db
      .insert(chains)
      .values([
        { chainId: 31337, name: 'Local A', rpcUrls: [opts.chainRpc.a], confirmations: 2, blockTimeMs: 1000 },
        { chainId: 31338, name: 'Local B', rpcUrls: [opts.chainRpc.b], confirmations: 3, blockTimeMs: 2000 },
      ])
      .onConflictDoUpdate({ target: chains.chainId, set: { rpcUrls: sql`excluded.rpc_urls` } });

    // Placeholder stablecoin addresses; Phase 5 deploy scripts overwrite them from the contract registry.
    await db
      .insert(assets)
      .values([
        { chainId: 31337, address: '0x0000000000000000000000000000000000000a01', symbol: 'mUSD', decimals: 6, kind: 'stable', priceSource: 'peg', reviewThresholdUsd: usdToMicro('10000') },
        { chainId: 31338, address: '0x0000000000000000000000000000000000000b01', symbol: 'mUSD', decimals: 6, kind: 'stable', priceSource: 'peg', reviewThresholdUsd: usdToMicro('10000') },
      ])
      .onConflictDoNothing();
  }

  // Wire deployed contracts: registry on the chain row, tracked assets point at the deployed tokens.
  for (const d of opts.deployments ?? []) {
    const updated = await db.update(chains).set({ contracts: d as unknown as Record<string, unknown> }).where(eq(chains.chainId, d.chainId)).returning({ id: chains.id });
    if (!updated.length) continue;
    await db.delete(assets).where(and(eq(assets.chainId, d.chainId), eq(assets.symbol, 'mUSD'), sql`${assets.address} <> ${d.stable.toLowerCase()}`));
    await db
      .insert(assets)
      .values([
        { chainId: d.chainId, address: d.stable.toLowerCase(), symbol: 'mUSD', decimals: 6, kind: 'stable', priceSource: 'peg', reviewThresholdUsd: usdToMicro('10000') },
        // pay with the platform token: credited at TWAP minus a 5% haircut; large payments go to review
        { chainId: d.chainId, address: d.token.toLowerCase(), symbol: 'VELUM', decimals: 18, kind: 'token', priceSource: 'twap', reviewThresholdUsd: usdToMicro('2000'), haircutBps: 500 },
      ])
      .onConflictDoNothing();
  }

  const isMock = (id: string) => id.startsWith('mock');
  const anthropicOn = prod && (opts.keyedProviders ?? []).includes('anthropic');
  const catalogRows = [
      { id: 'mock/chat-small', name: 'Mock Chat Small', maker: 'mock', kind: 'chat', context: 32_768, maxOutput: 1_024, family: 'openai', tools: true, vision: true, freeTrial: true },
      { id: 'mock/chat-large', name: 'Mock Chat Large', maker: 'mock', kind: 'chat', context: 200_000, maxOutput: 4_096, family: 'openai', tools: true, vision: true },
      { id: 'mock/embed', name: 'Mock Embeddings', maker: 'mock', kind: 'embedding', context: 8_192, family: 'openai' },
      { id: 'mock/image', name: 'Mock Image', maker: 'mock', kind: 'image', context: 0 },
      // Sealed: only ever routed to a TEE host with a fresh verified attestation (mock TEE in docker compose).
      { id: 'mock/sealed-chat', name: 'Mock Sealed Chat', maker: 'mock', kind: 'chat', context: 32_768, maxOutput: 1_024, family: 'openai', sealed: true },
      // Real upstream examples, DISABLED until an operator adds a pooled key (PROVIDER_KEYS) and enables them.
      // List prices mirror Anthropic's published per-1M-token rates; the platform's own sell price is the operator's call.
      { id: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', maker: 'anthropic', kind: 'chat', context: 1_000_000, maxOutput: 32_000, family: 'anthropic', tools: true, vision: true, enabled: false },
      { id: 'anthropic/claude-sonnet-5-5', name: 'Claude Sonnet 5.5', maker: 'anthropic', kind: 'chat', context: 1_000_000, maxOutput: 32_000, family: 'anthropic', tools: true, vision: true, enabled: false },
      { id: 'anthropic/claude-haiku-5-5', name: 'Claude Haiku 5.5', maker: 'anthropic', kind: 'chat', context: 1_000_000, maxOutput: 32_000, family: 'anthropic', tools: true, vision: true, freeTrial: true, enabled: false },
    ] satisfies Array<typeof modelCatalog.$inferInsert>;
  // production: never any mock model; Anthropic models switch on once a pooled Anthropic key is configured
  await db
    .insert(modelCatalog)
    .values(prod ? catalogRows.filter((r) => !isMock(r.id)).map((r) => ({ ...r, enabled: anthropicOn })) : catalogRows)
    .onConflictDoNothing();
  if (anthropicOn) await db.update(modelCatalog).set({ enabled: true }).where(sql`${modelCatalog.maker} = 'anthropic'`);

  const priceRows = [
      { modelId: 'mock/chat-small', version: 1, inPer1m: usdToMicro('0.15'), outPer1m: usdToMicro('0.60') },
      { modelId: 'mock/chat-large', version: 1, inPer1m: usdToMicro('3'), outPer1m: usdToMicro('15') },
      { modelId: 'mock/embed', version: 1, inPer1m: usdToMicro('0.02'), outPer1m: 0n },
      { modelId: 'mock/image', version: 1, inPer1m: 0n, outPer1m: 0n, unitPrice: usdToMicro('0.04') },
      { modelId: 'mock/sealed-chat', version: 1, inPer1m: usdToMicro('0.5'), outPer1m: usdToMicro('1.5') },
      // sell price = Anthropic list price (routes' cost below) + 25%
      { modelId: 'anthropic/claude-opus-5-5', version: 1, inPer1m: usdToMicro('5'), outPer1m: usdToMicro('25'), listPrice: usdToMicro('4'), listSource: 'anthropic' },
      { modelId: 'anthropic/claude-sonnet-5-5', version: 1, inPer1m: usdToMicro('2.5'), outPer1m: usdToMicro('12.5'), listPrice: usdToMicro('2'), listSource: 'anthropic' },
      { modelId: 'anthropic/claude-haiku-5-5', version: 1, inPer1m: usdToMicro('0.125'), outPer1m: usdToMicro('0.625'), listPrice: usdToMicro('0.1'), listSource: 'anthropic' },
    ] satisfies Array<typeof modelPrices.$inferInsert>;
  await db
    .insert(modelPrices)
    .values(prod ? priceRows.filter((r) => !isMock(r.modelId)) : priceRows)
    .onConflictDoNothing();

  const providerRows = [
      { id: 'mock', kind: 'mock', baseUrl: opts.mockProviderUrl },
      { id: 'mock-tee', kind: 'tee', baseUrl: opts.mockProviderUrl },
      { id: 'anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com' },
    ] satisfies Array<typeof providers.$inferInsert>;
  await db
    .insert(providers)
    .values(prod ? providerRows.filter((r) => !isMock(r.id)) : providerRows)
    .onConflictDoNothing();
  if (!prod) await db.update(providers).set({ baseUrl: opts.mockProviderUrl }).where(sql`${providers.id} in ('mock', 'mock-tee')`);

  const routeRows = [
      ...['mock/chat-small', 'mock/chat-large', 'mock/embed', 'mock/image'].map((m) => ({
        modelId: m,
        providerId: 'mock',
        upstreamModel: m.replace('mock/', ''),
      })),
      { modelId: 'mock/sealed-chat', providerId: 'mock-tee', upstreamModel: 'chat' },
      ...[
        ['anthropic/claude-opus-5-5', 'claude-opus-5-5', '4', '20'],
        ['anthropic/claude-sonnet-5-5', 'claude-sonnet-5-5', '2', '10'],
        ['anthropic/claude-haiku-5-5', 'claude-haiku-5-5', '0.1', '0.5'],
      ].map(([modelId, upstreamModel, i, o]) => ({ modelId: modelId!, providerId: 'anthropic', upstreamModel: upstreamModel!, costInPer1m: usdToMicro(i!), costOutPer1m: usdToMicro(o!) })),
    ] satisfies Array<typeof providerRoutes.$inferInsert>;
  await db
    .insert(providerRoutes)
    .values(prod ? routeRows.filter((r) => !isMock(r.providerId)) : routeRows)
    .onConflictDoNothing();

  // Google Gemini (production): enabled once a pooled 'google' key is configured.
  // Costs are list prices per 1M tokens (3.8 Flash at its post-intro rate); sell price = cost + 25%. Operator can re-price in /admin.
  if (prod) {
    const googleOn = (opts.keyedProviders ?? []).includes('google');
    const base = opts.googleBaseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    await db
      .insert(providers)
      .values({ id: 'google', kind: 'google', baseUrl: base })
      .onConflictDoUpdate({ target: providers.id, set: { baseUrl: base } });
    const gemini = [
      { id: 'google/gemini-3.5-flash-lite', upstream: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', costIn: '0.30', costOut: '2.50', sellIn: '0.375', sellOut: '3.125' },
      { id: 'google/gemini-3.8-flash', upstream: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', costIn: '1.50', costOut: '7.50', sellIn: '1.875', sellOut: '9.375' },
    ];
    for (const g of gemini) {
      await db
        .insert(modelCatalog)
        .values({ id: g.id, name: g.name, maker: 'google', kind: 'chat', context: 1_000_000, maxOutput: 8_192, family: 'google', tools: true, vision: true, enabled: googleOn })
        .onConflictDoUpdate({ target: modelCatalog.id, set: { enabled: googleOn } });
      await db.insert(modelPrices).values({ modelId: g.id, version: 1, inPer1m: usdToMicro(g.sellIn), outPer1m: usdToMicro(g.sellOut), listPrice: usdToMicro(g.costIn), listSource: 'google' }).onConflictDoNothing();
      await db
        .insert(providerRoutes)
        .values({ modelId: g.id, providerId: 'google', upstreamModel: g.upstream, costInPer1m: usdToMicro(g.costIn), costOutPer1m: usdToMicro(g.costOut) })
        .onConflictDoNothing();
    }
  }

  // NVIDIA API catalog (build.nvidia.com, OpenAI-compatible): enabled once a pooled 'nvidia' key is configured.
  // Hosted on NVIDIA's free developer credits, so upstream cost is recorded as 0; sell price is a low placeholder.
  // `free` puts a model in the free trial (landing-page chat): only ones that answer reliably on the free key.
  // Mistral Large 4 hung for 100+ s on 2026-12-02, so it stays paid-only.
  if (prod) {
    const nvidiaOn = (opts.keyedProviders ?? []).includes('nvidia');
    const base = 'https://integrate.api.nvidia.com/v1';
    await db
      .insert(providers)
      .values({ id: 'nvidia', kind: 'openai_compat', baseUrl: base })
      .onConflictDoUpdate({ target: providers.id, set: { baseUrl: base } });
    // model ids as listed by https://integrate.api.nvidia.com/v1/models (Dec 2026); retired ids answer 410.
    // Tested through the gateway on 2026-12-01: these two answer; z-ai/glm-5.3-flash timed out and
    // moonshotai/kimi-k3.1-pro failed upstream on the free key, so they are left out.
    const nv: Array<{ id: string; upstream: string; name: string; context: number; kind?: 'chat' | 'embedding'; free?: boolean }> = [
      { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', upstream: 'nvidia/nemotron-3.5-lightning-30b-a3b', name: 'Nemotron 3.5 Lightning 30B', context: 128_000, free: true },
      { id: 'nvidia/mistral-large-4', upstream: 'mistralai/mistral-large-4-1t-a52b', name: 'Mistral Large 4', context: 128_000 },
      { id: 'nvidia/nemotron-3.5-embed-1b', upstream: 'nvidia/nemotron-3.5-embed-1b', name: 'Nemotron 3.5 Embed 1B', context: 8_192, kind: 'embedding' },
    ];
    // models dropped from this list (e.g. retired upstream) are switched off, never deleted (history keeps referring to them)
    await db
      .update(modelCatalog)
      .set({ enabled: false })
      .where(sql`${modelCatalog.maker} = 'nvidia' and ${modelCatalog.id} not in (${sql.join(nv.map((m) => sql`${m.id}`), sql`, `)})`);
    for (const m of nv) {
      const embed = m.kind === 'embedding';
      await db
        .insert(modelCatalog)
        .values(
          embed
            ? { id: m.id, name: m.name, maker: 'nvidia', kind: 'embedding', context: m.context, family: 'openai', enabled: nvidiaOn }
            : { id: m.id, name: m.name, maker: 'nvidia', kind: 'chat', context: m.context, maxOutput: 4_096, family: 'openai', tools: true, freeTrial: !!m.free, enabled: nvidiaOn },
        )
        .onConflictDoUpdate({ target: modelCatalog.id, set: { enabled: nvidiaOn, freeTrial: !!m.free } });
      await db
        .insert(modelPrices)
        .values({ modelId: m.id, version: 1, inPer1m: usdToMicro(embed ? '0.01' : '0.20'), outPer1m: embed ? 0n : usdToMicro('0.40') })
        .onConflictDoNothing();
      await db
        .insert(providerRoutes)
        .values({ modelId: m.id, providerId: 'nvidia', upstreamModel: m.upstream, costInPer1m: 0n, costOutPer1m: 0n })
        .onConflictDoNothing();
    }
  }

  if (opts.localLlm) {
    const l = opts.localLlm;
    const on = (opts.keyedProviders ?? []).includes('local');
    await db
      .insert(providers)
      .values({ id: 'local', kind: 'openai_compat', baseUrl: l.baseUrl })
      .onConflictDoUpdate({ target: providers.id, set: { baseUrl: l.baseUrl } });
    await db
      .insert(modelCatalog)
      .values({ id: l.id, name: l.name, maker: l.maker, kind: 'chat', context: l.context, maxOutput: l.maxOutput, family: 'openai', freeTrial: true, enabled: on })
      .onConflictDoUpdate({ target: modelCatalog.id, set: { enabled: on, freeTrial: true } });
    // self-hosted: no upstream cost; a near-zero sell price keeps paid calls on the normal hold/settle path
    await db.insert(modelPrices).values({ modelId: l.id, version: 1, inPer1m: usdToMicro('0.02'), outPer1m: usdToMicro('0.05') }).onConflictDoNothing();
    await db
      .insert(providerRoutes)
      .values({ modelId: l.id, providerId: 'local', upstreamModel: l.upstreamModel, costInPer1m: 0n, costOutPer1m: 0n })
      .onConflictDoNothing();
  }

  if (opts.localLlm && opts.localEmbed) {
    const e = opts.localEmbed;
    const on = (opts.keyedProviders ?? []).includes('local');
    await db
      .insert(modelCatalog)
      .values({ id: e.id, name: e.name, maker: e.maker, kind: 'embedding', context: e.context, family: 'openai', freeTrial: true, enabled: on })
      .onConflictDoUpdate({ target: modelCatalog.id, set: { enabled: on, freeTrial: true } });
    await db.insert(modelPrices).values({ modelId: e.id, version: 1, inPer1m: usdToMicro('0.01'), outPer1m: 0n }).onConflictDoNothing();
    await db
      .insert(providerRoutes)
      .values({ modelId: e.id, providerId: 'local', upstreamModel: e.upstreamModel, costInPer1m: 0n, costOutPer1m: 0n })
      .onConflictDoNothing();
  }

  if (opts.admins?.length) await new AdminService(db, opts.kms, opts.hmac).bootstrap(opts.admins);

  // One anonymous-credit issuer key ($0.10 tokens). Few public keys = no per-user key tagging.
  const [anonKey] = await db.select({ id: anonKeys.id }).from(anonKeys).limit(1);
  if (!anonKey && opts.anonKey !== false) await AnonCredits.createKey(db, opts.kms, usdToMicro('0.10'));

  let demoAccountId: string | undefined;
  if (opts.demo !== false && !prod) {
    const addrHmac = opts.hmac.address(DEMO_ADDRESS);
    await db
      .insert(accounts)
      .values({ addrHmac, addrEnc: await seal(opts.kms, DEMO_ADDRESS.toLowerCase(), 'accounts.addr_enc') })
      .onConflictDoNothing();
    const [acc] = await db.select({ id: accounts.id }).from(accounts).where(sql`${accounts.addrHmac} = ${addrHmac}`);
    demoAccountId = acc!.id;
    const dep = await ledger.deposit({ accountId: demoAccountId, amount: usdToMicro('25'), idemKey: 'seed:demo', meta: { source: 'seed' } });
    if (!dep.replayed) {
      await db.insert(auditLog).values({ actor: 'system', action: 'seed.demo_deposit', target: demoAccountId, diff: { amount: '25000000' } });
    }
  }
  return demoAccountId ? { demoAccountId } : {};
}
