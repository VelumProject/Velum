import { z } from 'zod';

/** base64 secret that decodes to at least `minBytes` bytes. */
export const b64Secret = (minBytes: number) =>
  z
    .string()
    .min(1)
    .refine((s) => Buffer.from(s, 'base64').length >= minBytes, {
      message: `must be base64 of >= ${minBytes} bytes`,
    });

const port = z.coerce.number().int().min(1).max(65535);

export const commonEnv = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  BUILD_SHA: z.string().default('dev'),
  /** sha256 digest of the running image, injected at deploy time (an image cannot contain its own digest). */
  IMAGE_DIGEST: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  METRICS_PORT: port.default(9464),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  BRAND_NAME: z.string().min(1).default('Velum'),
  BRAND_TICKER: z.string().regex(/^[A-Z0-9]{2,10}$/).default('VELUM'),
  API_KEY_PREFIX: z.string().regex(/^[a-z0-9]{2,8}$/).default('gw'),
});

export const dbEnv = z.object({
  DATABASE_URL: z.string().startsWith('postgres'),
});

export const redisEnv = z.object({
  REDIS_URL: z.string().startsWith('redis'),
});

export const secretsEnv = z.object({
  KMS_PROVIDER: z.enum(['local']).default('local'),
  KMS_LOCAL_MASTER_KEY: b64Secret(32),
  HMAC_PEPPER: b64Secret(32),
});

export class EnvError extends Error {
  override name = 'EnvError';
}

/**
 * Validate env and fail fast. The error lists offending KEYS and reasons only — never values.
 */
export function loadEnv<S extends z.ZodType>(schema: S, source: Record<string, string | undefined> = process.env): z.infer<S> {
  const res = schema.safeParse(source);
  if (!res.success) {
    const lines = res.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new EnvError(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return res.data;
}
