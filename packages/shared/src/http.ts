import { z } from 'zod';

export type TrustProxy = boolean | string | ((addr: string, hop: number) => boolean);

/**
 * TRUST_PROXY env: "false" (default, use the socket address), "true", a hop count ("1"), or a CIDR list.
 * Only affects the in-memory client IP used for hashing and CIDR allow-lists.
 */
export const trustProxyEnv = z
  .string()
  .default('false')
  .transform((v): TrustProxy => {
    if (v === 'false') return false;
    if (v === 'true') return true;
    if (/^\d+$/.test(v)) {
      const hops = Number(v);
      return (_addr: string, hop: number) => hop < hops;
    }
    return v;
  });
