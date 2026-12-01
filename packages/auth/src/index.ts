export * from './tokens.ts';
export * from './nonce-store.ts';
export * from './siwe.ts';
export * from './client-context.ts';
export * from './accounts.ts';
export * from './sessions.ts';
export * from './api-keys.ts';
export * from './totp.ts';
export * from './audit.ts';
export * from './admin.ts';

/** Parse "0xabc:owner,0xdef:viewer" (ADMIN_BOOTSTRAP env). */
export function parseAdminBootstrap(s: string | undefined): Array<{ address: string; role: 'owner' | 'operator' | 'viewer' }> {
  if (!s?.trim()) return [];
  return s.split(',').map((part) => {
    const [address, role] = part.trim().split(':');
    if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address) || (role !== 'owner' && role !== 'operator' && role !== 'viewer')) {
      throw new Error('ADMIN_BOOTSTRAP entries must look like 0x<40 hex>:owner|operator|viewer');
    }
    return { address, role };
  });
}
