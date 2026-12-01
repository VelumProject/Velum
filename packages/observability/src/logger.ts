import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

/**
 * PII policy: never log prompts, completions, IPs, user agents, cookies, credentials or full wallet addresses.
 * Two layers:
 *  1. key-based redaction (pino `redact`) for known sensitive field names at depth 0..3;
 *  2. value-based scrubbing of every string (EVM addresses -> 0xabcd…1234, IPs -> [ip]) incl. the message.
 */
export const SENSITIVE_KEYS = [
  'prompt', 'prompts', 'messages', 'input', 'inputs', 'completion', 'completions', 'choices', 'content',
  'ip', 'ips', 'ipAddress', 'remoteAddress', 'clientIp', 'x-forwarded-for', 'userAgent', 'user-agent', 'user_agent', 'ua',
  'cookie', 'cookies', 'set-cookie', 'authorization', 'password', 'secret', 'apiKey', 'api_key', 'token', 'accessToken',
  'refreshToken', 'privateKey', 'mnemonic', 'signature', 'siweMessage', 'email', 'address', 'addr', 'wallet', 'headers',
] as const;

function redactPaths(): string[] {
  const out: string[] = [];
  for (const k of SENSITIVE_KEYS) {
    const p = /^[A-Za-z_$][\w$]*$/.test(k) ? k : `["${k}"]`;
    const join = (prefix: string) => (p.startsWith('[') ? `${prefix}${p}` : `${prefix}.${p}`);
    out.push(p, join('*'), join('*.*'), join('*.*.*'));
  }
  return out;
}

const EVM_ADDR = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const IPV4 = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
const IPV6 = /\b(?:[0-9a-fA-F]{1,4}:){4,7}[0-9a-fA-F]{1,4}\b/g;

export function scrubString(s: string): string {
  return s
    .replace(EVM_ADDR, (a) => `${a.slice(0, 6)}…${a.slice(-4)}`)
    .replace(IPV4, '[ip]')
    .replace(IPV6, '[ip]');
}

export function scrubDeep(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return scrubString(v);
  if (depth > 6 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, depth + 1));
  if (v instanceof Error) return v; // handled by err serializer
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) out[k] = scrubDeep(val, depth + 1);
  return out;
}

export function createLogger(opts: { service: string; level?: string; destination?: DestinationStream; base?: Record<string, unknown> }): Logger {
  const options: LoggerOptions = {
    level: opts.level ?? 'info',
    base: { service: opts.service, ...opts.base },
    messageKey: 'msg',
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: redactPaths(), censor: '[redacted]' },
    serializers: {
      err: (e: unknown) => {
        const s = pino.stdSerializers.err(e as Error);
        return { type: s.type, message: scrubString(s.message ?? ''), stack: s.stack ? scrubString(s.stack) : undefined, code: (s as { code?: unknown }).code };
      },
      // Fastify passes req/res; keep only non-identifying fields.
      req: (r: { method?: string; routeOptions?: { url?: string }; url?: string; id?: string }) => ({
        id: r.id,
        method: r.method,
        route: r.routeOptions?.url ?? (r.url ? r.url.split('?')[0] : undefined),
      }),
      res: (r: { statusCode?: number }) => ({ statusCode: r.statusCode }),
    },
    formatters: {
      log: (obj) => scrubDeep(obj) as Record<string, unknown>,
    },
    hooks: {
      logMethod(args, method) {
        const scrubbed = args.map((a) => (typeof a === 'string' ? scrubString(a) : a)) as typeof args;
        return method.apply(this, scrubbed);
      },
    },
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}

export type { Logger };
