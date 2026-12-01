import type { Hmacer } from '@gw/crypto';

/** What we know about the caller. Raw values are used in-memory only and never persisted or logged. */
export interface ClientContext {
  ip: string;
  userAgent: string;
}

/** Low-entropy, human-readable label: "<Browser> on <OS>". */
export function deviceLabel(ua: string): string {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'unknown OS';
  return `${browser} on ${os}`;
}

export function contextHashes(h: Hmacer, ctx: ClientContext): { ipHmac: string; uaHmac: string } {
  return { ipHmac: h.hex('ip', ctx.ip), uaHmac: h.hex('ua', ctx.userAgent) };
}
