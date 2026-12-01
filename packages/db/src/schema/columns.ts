import { customType, timestamp } from 'drizzle-orm/pg-core';

/**
 * Integer micro-USD (or raw token units) as NUMERIC(38,0) <-> bigint.
 * Drivers return NUMERIC as string; we never let it pass through a JS number.
 */
export const money = customType<{ data: bigint; driverData: string }>({
  dataType: () => 'numeric(38, 0)',
  toDriver: (v) => {
    if (typeof v !== 'bigint') throw new TypeError('money column requires bigint');
    return v.toString();
  },
  fromDriver: (v) => {
    if (typeof v === 'number') throw new TypeError('money column returned a JS number (precision loss risk)');
    return BigInt(v as string);
  },
});

export const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();
