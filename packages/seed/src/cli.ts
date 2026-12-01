import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { loadDeploymentFile } from '@gw/chain';
import { parseAdminBootstrap } from '@gw/auth';
import { createKms, Hmacer } from '@gw/crypto';
import { createPgDb } from '@gw/db';
import { dbEnv, loadEnv, secretsEnv } from '@gw/shared';
import { seed } from './seed.ts';

const env = loadEnv(
  dbEnv.extend(secretsEnv.shape).extend({
    MOCK_PROVIDER_URL: z.url().default('http://mock-provider:8090/v1'),
    CHAIN_A_RPC: z.url().default('http://anvil-a:8545'),
    CHAIN_B_RPC: z.url().default('http://anvil-b:8545'),
    SEED_DEMO: z.enum(['true', 'false']).default('true'),
    ADMIN_BOOTSTRAP: z.string().optional(),
    DEPLOYMENTS_DIR: z.string().default(fileURLToPath(new URL('../../../contracts/deployments', import.meta.url))),
    SEED_PROFILE: z.enum(['demo', 'production']).default('demo'),
    /** production: JSON array of {chainId, name, rpcUrls, confirmations, blockTimeMs} */
    CHAINS: z.string().optional(),
    /** only the provider ids are read (to enable their models); the keys themselves are never touched here */
    PROVIDER_KEYS: z.string().optional(),
    /** self-hosted OpenAI-compatible model server, e.g. http://127.0.0.1:11434/v1 (Ollama) */
    GOOGLE_BASE_URL: z.url().optional(),
    LOCAL_LLM_URL: z.url().optional(),
    LOCAL_LLM_MODEL: z.string().default('qwen2.5:1.5b'),
    LOCAL_LLM_ID: z.string().default('qwen/qwen2.5-1.5b-instruct'),
    LOCAL_LLM_NAME: z.string().default('Qwen2.5 1.5B Instruct'),
    LOCAL_LLM_CONTEXT: z.coerce.number().int().positive().default(4096),
    LOCAL_LLM_MAX_OUTPUT: z.coerce.number().int().positive().default(1024),
    /** embedding model on the same server; set to '' to skip */
    LOCAL_EMBED_MODEL: z.string().default('nomic-embed-text'),
    LOCAL_EMBED_ID: z.string().default('nomic/nomic-embed-text-v1.5'),
    LOCAL_EMBED_NAME: z.string().default('Nomic Embed Text v1.5'),
    LOCAL_EMBED_CONTEXT: z.coerce.number().int().positive().default(2048),
  }),
);
const chainSchema = z.array(
  z.object({ chainId: z.number().int().positive(), name: z.string().min(1), rpcUrls: z.array(z.url()).min(1), confirmations: z.number().int().min(1), blockTimeMs: z.number().int().positive() }),
);
const prodChains = env.CHAINS ? chainSchema.parse(JSON.parse(env.CHAINS)) : [];
const keyedProviders = env.PROVIDER_KEYS ? Object.keys(JSON.parse(env.PROVIDER_KEYS) as Record<string, unknown>) : [];
if (env.SEED_PROFILE === 'production' && !prodChains.length) console.warn('SEED_PROFILE=production without CHAINS: no chains seeded yet');
const deployments = existsSync(env.DEPLOYMENTS_DIR)
  ? readdirSync(env.DEPLOYMENTS_DIR).filter((f) => f.endsWith('.json')).map((f) => loadDeploymentFile(join(env.DEPLOYMENTS_DIR, f)))
  : [];
const admins = parseAdminBootstrap(env.ADMIN_BOOTSTRAP);
const h = createPgDb(env.DATABASE_URL, { max: 2, applicationName: 'gw-seed' });
try {
  const r = await seed(h.db, {
    kms: createKms(env),
    hmac: new Hmacer(env.HMAC_PEPPER),
    mockProviderUrl: env.MOCK_PROVIDER_URL,
    chainRpc: { a: env.CHAIN_A_RPC, b: env.CHAIN_B_RPC },
    demo: env.SEED_DEMO === 'true',
    admins,
    deployments,
    profile: env.SEED_PROFILE,
    chains: prodChains,
    keyedProviders,
    ...(env.GOOGLE_BASE_URL ? { googleBaseUrl: env.GOOGLE_BASE_URL } : {}),
    ...(env.LOCAL_LLM_URL
      ? {
          localLlm: {
            baseUrl: env.LOCAL_LLM_URL,
            upstreamModel: env.LOCAL_LLM_MODEL,
            id: env.LOCAL_LLM_ID,
            name: env.LOCAL_LLM_NAME,
            maker: env.LOCAL_LLM_ID.split('/')[0]!,
            context: env.LOCAL_LLM_CONTEXT,
            maxOutput: env.LOCAL_LLM_MAX_OUTPUT,
          },
          ...(env.LOCAL_EMBED_MODEL
            ? {
                localEmbed: {
                  upstreamModel: env.LOCAL_EMBED_MODEL,
                  id: env.LOCAL_EMBED_ID,
                  name: env.LOCAL_EMBED_NAME,
                  maker: env.LOCAL_EMBED_ID.split('/')[0]!,
                  context: env.LOCAL_EMBED_CONTEXT,
                },
              }
            : {}),
        }
      : {}),
  });
  console.log('seed complete', r.demoAccountId ? '(demo account ready)' : '', `contracts for chains: ${deployments.map((d) => d.chainId).join(', ') || 'none'}`);
} finally {
  await h.close();
}
