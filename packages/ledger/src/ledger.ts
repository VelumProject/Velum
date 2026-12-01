import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import {
  balancesCache,
  holds,
  journalEntries,
  journalTx,
  ledgerAccounts,
  type Db,
  type Tx,
} from '@gw/db';
import { minBig } from '@gw/shared';
import {
  HoldNotFoundError,
  IdempotencyConflictError,
  InsufficientFundsError,
  LedgerError,
  UnbalancedPostingError,
} from './errors.ts';

export type SystemAccount = 'treasury' | 'provider_cost' | 'promo' | 'holder_pool' | 'burn_reserve' | 'fees' | 'anon_pool';
export type JournalType = (typeof journalTx.$inferInsert)['type'];

/**
 * Sign convention: a user's balance is positive when the platform owes them credit.
 * `treasury` is the external-money contra account (goes negative as deposits come in);
 * `promo` and `provider_cost` are contra/loss accounts that may also go negative/positive freely.
 * Revenue lands in `fees`. Accounts that can never go below zero: every user account, fees, holder_pool, burn_reserve.
 */
export const SYSTEM_ACCOUNTS: Record<SystemAccount, { allowNegative: boolean }> = {
  treasury: { allowNegative: true },
  provider_cost: { allowNegative: true },
  promo: { allowNegative: true },
  holder_pool: { allowNegative: false },
  burn_reserve: { allowNegative: false },
  fees: { allowNegative: false },
  /** Value of outstanding anonymous credit tokens (liability without an account link). */
  anon_pool: { allowNegative: false },
};

export type AccountRef = { system: SystemAccount } | { user: string };

export interface PostingLine {
  ledgerAccountId: string;
  amount: bigint;
}
export interface PostingInput {
  type: JournalType;
  idemKey: string;
  lines: PostingLine[];
  meta?: Record<string, unknown>;
}
export interface PostingResult {
  txId: string;
  replayed: boolean;
}

/** Runs inside the hold's DB transaction (e.g. bump api_keys.reserved with a cap check). Throw to abort the hold. */
export type HoldGuard = (tx: Tx, hold: { accountId: string; amount: bigint }) => Promise<void>;

export interface HoldResult {
  holdId: string;
  txId: string;
  amount: bigint;
  replayed: boolean;
}

export interface CloseResult {
  holdId: string;
  status: 'settled' | 'released';
  held: bigint;
  charged: bigint;
  released: bigint;
  /** Actual cost above the hold, absorbed by the platform (provider_cost loss). */
  overage: bigint;
  replayed: boolean;
}

export interface UserBalance {
  available: bigint;
  held: bigint;
}

/**
 * Runs inside the transaction that closes a hold (settle, release, expiry), only on the first (non-replayed) close.
 * Used e.g. to move api_keys.reserved -> spent no matter which service closes the hold. Throw to abort the close.
 */
export type CloseHook = (
  tx: Tx,
  e: { holdId: string; accountId: string; meta: Record<string, unknown>; status: 'settled' | 'released'; held: bigint; charged: bigint },
) => Promise<void>;

export interface LedgerOptions {
  /** Default hold lifetime; expired open holds are released by the maintenance worker. */
  holdTtlMs?: number;
  closeHooks?: CloseHook[];
  /** Observability hook (metrics); must not throw. */
  onEvent?: (e: { kind: 'overage'; holdId: string; overage: bigint; meta: Record<string, unknown> }) => void;
}

/**
 * The ONLY code allowed to write journal_tx / journal_entries / balances_cache / holds.
 * Every public method is one atomic DB transaction; pass `tx` to compose it into a caller's transaction
 * (it then runs in a SAVEPOINT so a failed operation never leaves partial effects behind).
 */
export class Ledger {
  readonly db: Db;
  readonly #opts: Required<Pick<LedgerOptions, 'holdTtlMs'>> & LedgerOptions;
  readonly #system = new Map<SystemAccount, string>();

  constructor(db: Db, opts: LedgerOptions = {}) {
    this.db = db;
    this.#opts = { holdTtlMs: 15 * 60_000, ...opts };
  }

  #run<T>(tx: Tx | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return tx ? (tx.transaction(fn) as Promise<T>) : (this.db.transaction(fn) as Promise<T>);
  }

  // ---------------------------------------------------------------- accounts

  async ensureSystemAccounts(tx?: Tx): Promise<Record<SystemAccount, string>> {
    const out = {} as Record<SystemAccount, string>;
    await this.#run(tx, async (t) => {
      for (const [name, cfg] of Object.entries(SYSTEM_ACCOUNTS) as [SystemAccount, { allowNegative: boolean }][]) {
        out[name] = await this.#ensureAccount(t, name, null, 'available', cfg.allowNegative);
      }
    });
    // Only cache ids we know are committed.
    if (!tx) for (const [k, v] of Object.entries(out)) this.#system.set(k as SystemAccount, v);
    return out;
  }

  /** System accounts are created once at deploy time (seed / ensureSystemAccounts); money paths only read them. */
  async #systemId(t: Tx, name: SystemAccount): Promise<string> {
    const cached = this.#system.get(name);
    if (cached) return cached;
    const [row] = await t
      .select({ id: ledgerAccounts.id })
      .from(ledgerAccounts)
      .where(and(eq(ledgerAccounts.ownerType, name), isNull(ledgerAccounts.ownerId), eq(ledgerAccounts.kind, 'available')));
    if (!row) throw new LedgerError('system_account_missing', `system account ${name} missing; run ensureSystemAccounts()`);
    this.#system.set(name, row.id);
    return row.id;
  }

  async ensureUserAccounts(accountId: string, tx?: Tx): Promise<{ available: string; held: string }> {
    return this.#run(tx, (t) => this.#userAccounts(t, accountId));
  }

  async #userAccounts(t: Tx, accountId: string): Promise<{ available: string; held: string }> {
    const rows = await t
      .select({ id: ledgerAccounts.id, kind: ledgerAccounts.kind })
      .from(ledgerAccounts)
      .where(and(eq(ledgerAccounts.ownerType, 'user'), eq(ledgerAccounts.ownerId, accountId)));
    let available = rows.find((r) => r.kind === 'available')?.id;
    let held = rows.find((r) => r.kind === 'held')?.id;
    available ??= await this.#ensureAccount(t, 'user', accountId, 'available', false);
    held ??= await this.#ensureAccount(t, 'user', accountId, 'held', false);
    return { available, held };
  }

  async #ensureAccount(
    t: Tx,
    ownerType: (typeof ledgerAccounts.$inferInsert)['ownerType'],
    ownerId: string | null,
    kind: 'available' | 'held',
    allowNegative: boolean,
  ): Promise<string> {
    await t.insert(ledgerAccounts).values({ ownerType, ownerId, kind, allowNegative }).onConflictDoNothing();
    const [row] = await t
      .select({ id: ledgerAccounts.id, allowNegative: ledgerAccounts.allowNegative })
      .from(ledgerAccounts)
      .where(
        and(
          eq(ledgerAccounts.ownerType, ownerType),
          ownerId === null ? isNull(ledgerAccounts.ownerId) : eq(ledgerAccounts.ownerId, ownerId),
          eq(ledgerAccounts.currency, 'USD_MICRO'),
          eq(ledgerAccounts.kind, kind),
        ),
      );
    if (!row) throw new LedgerError('account_missing', 'ledger account could not be created');
    await t
      .insert(balancesCache)
      .values({ ledgerAccountId: row.id, amount: 0n, version: 0n, floorZero: !row.allowNegative })
      .onConflictDoNothing();
    return row.id;
  }

  async #resolve(t: Tx, ref: AccountRef): Promise<string> {
    return 'system' in ref ? this.#systemId(t, ref.system) : (await this.#userAccounts(t, ref.user)).available;
  }

  // ---------------------------------------------------------------- core posting

  /**
   * Post a balanced set of lines atomically and idempotently.
   * Balance rows are locked in ledger-account-id order (deadlock-free) via a guarded UPDATE
   * `... WHERE NOT floor_zero OR amount + delta >= 0`, so concurrent debits can never overdraw.
   */
  async post(input: PostingInput, tx?: Tx): Promise<PostingResult> {
    return this.#run(tx, (t) => this.#post(t, input));
  }

  async #post(t: Tx, input: PostingInput): Promise<PostingResult> {
    const merged = new Map<string, bigint>();
    for (const l of input.lines) {
      if (typeof l.amount !== 'bigint') throw new LedgerError('bad_amount', 'amount must be bigint');
      merged.set(l.ledgerAccountId, (merged.get(l.ledgerAccountId) ?? 0n) + l.amount);
    }
    const lines = [...merged.entries()].filter(([, a]) => a !== 0n).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sum = lines.reduce((s, [, a]) => s + a, 0n);
    if (sum !== 0n) throw new UnbalancedPostingError(sum);
    if (lines.length === 0) throw new LedgerError('empty_posting', 'posting has no non-zero lines');
    if (!input.idemKey) throw new LedgerError('missing_idem_key', 'idempotency key required');

    const [created] = await t
      .insert(journalTx)
      .values({ type: input.type, idemKey: input.idemKey, meta: input.meta ?? {} })
      .onConflictDoNothing({ target: journalTx.idemKey })
      .returning({ id: journalTx.id });

    if (!created) {
      const [existing] = await t
        .select({ id: journalTx.id, type: journalTx.type })
        .from(journalTx)
        .where(eq(journalTx.idemKey, input.idemKey));
      if (!existing || existing.type !== input.type) throw new IdempotencyConflictError(input.idemKey);
      return { txId: existing.id, replayed: true };
    }

    for (const [la, delta] of lines) {
      const d = delta.toString();
      const updated = await t
        .update(balancesCache)
        .set({
          amount: sql`${balancesCache.amount} + ${d}::numeric`,
          version: sql`${balancesCache.version} + 1`,
        })
        .where(
          and(
            eq(balancesCache.ledgerAccountId, la),
            sql`(NOT ${balancesCache.floorZero} OR ${balancesCache.amount} + ${d}::numeric >= 0)`,
          ),
        )
        .returning({ id: balancesCache.ledgerAccountId });
      if (updated.length === 0) {
        const [exists] = await t
          .select({ id: balancesCache.ledgerAccountId })
          .from(balancesCache)
          .where(eq(balancesCache.ledgerAccountId, la));
        if (!exists) throw new LedgerError('account_missing', `ledger account ${la} has no balance row`);
        throw new InsufficientFundsError(la);
      }
    }

    await t.insert(journalEntries).values(lines.map(([la, amount]) => ({ txId: created.id, ledgerAccountId: la, amountSigned: amount })));
    return { txId: created.id, replayed: false };
  }

  // ---------------------------------------------------------------- transfers

  /** Generic two-leg transfer (deposit, promo credit, holder credit, refund...). */
  async transfer(
    input: { type: JournalType; idemKey: string; from: AccountRef; to: AccountRef; amount: bigint; meta?: Record<string, unknown> },
    tx?: Tx,
  ): Promise<PostingResult> {
    if (input.amount <= 0n) throw new LedgerError('bad_amount', 'amount must be > 0');
    return this.#run(tx, async (t) => {
      const from = await this.#resolve(t, input.from);
      const to = await this.#resolve(t, input.to);
      return this.#post(t, {
        type: input.type,
        idemKey: input.idemKey,
        meta: input.meta ?? {},
        lines: [
          { ledgerAccountId: from, amount: -input.amount },
          { ledgerAccountId: to, amount: input.amount },
        ],
      });
    });
  }

  /** Credit a confirmed on-chain deposit. idemKey must be the natural key `chainId:txHash:logIndex`. */
  deposit(input: { accountId: string; amount: bigint; idemKey: string; meta?: Record<string, unknown> }, tx?: Tx) {
    return this.transfer(
      { type: 'deposit', idemKey: `deposit:${input.idemKey}`, from: { system: 'treasury' }, to: { user: input.accountId }, amount: input.amount, meta: input.meta ?? {} },
      tx,
    );
  }

  /** Compensating entries for a previous posting (e.g. a reorged deposit). Never mutates the original. */
  async reverse(input: { txId: string; idemKey: string; meta?: Record<string, unknown> }, tx?: Tx): Promise<PostingResult> {
    return this.#run(tx, async (t) => {
      const lines = await t
        .select({ ledgerAccountId: journalEntries.ledgerAccountId, amount: journalEntries.amountSigned })
        .from(journalEntries)
        .where(eq(journalEntries.txId, input.txId));
      if (lines.length === 0) throw new LedgerError('tx_not_found', `journal tx ${input.txId} not found`);
      return this.#post(t, {
        type: 'reversal',
        idemKey: input.idemKey,
        meta: { ...input.meta, reverses: input.txId },
        lines: lines.map((l) => ({ ledgerAccountId: l.ledgerAccountId, amount: -l.amount })),
      });
    });
  }

  // ---------------------------------------------------------------- holds

  /** Reserve worst-case cost: available -> held. Atomic, no overdraft, idempotent by idemKey. */
  async hold(
    input: { accountId: string; amount: bigint; idemKey: string; meta?: Record<string, unknown>; ttlMs?: number; guards?: HoldGuard[] },
    tx?: Tx,
  ): Promise<HoldResult> {
    if (input.amount <= 0n) throw new LedgerError('bad_amount', 'hold amount must be > 0');
    return this.#run(tx, async (t) => {
      const acc = await this.#userAccounts(t, input.accountId);
      const res = await this.#post(t, {
        type: 'hold',
        idemKey: `hold:${input.idemKey}`,
        meta: input.meta ?? {},
        lines: [
          { ledgerAccountId: acc.available, amount: -input.amount },
          { ledgerAccountId: acc.held, amount: input.amount },
        ],
      });
      if (res.replayed) {
        const [h] = await t.select({ id: holds.id, amount: holds.amount, accountId: holds.accountId }).from(holds).where(eq(holds.holdTxId, res.txId));
        if (!h || h.accountId !== input.accountId || h.amount !== input.amount) throw new IdempotencyConflictError(input.idemKey);
        return { holdId: h.id, txId: res.txId, amount: h.amount, replayed: true };
      }
      for (const g of input.guards ?? []) await g(t, { accountId: input.accountId, amount: input.amount });
      const [h] = await t
        .insert(holds)
        .values({
          accountId: input.accountId,
          availableLa: acc.available,
          heldLa: acc.held,
          amount: input.amount,
          holdTxId: res.txId,
          meta: input.meta ?? {},
          expiresAt: new Date(Date.now() + (input.ttlMs ?? this.#opts.holdTtlMs)),
        })
        .returning({ id: holds.id });
      return { holdId: h!.id, txId: res.txId, amount: input.amount, replayed: false };
    });
  }

  /**
   * Capture the actual cost and release the remainder in ONE posting.
   * If cost > hold: charge the full hold and book the excess as a platform loss (treasury -> provider_cost).
   */
  settle(input: { holdId: string; cost: bigint; meta?: Record<string, unknown> }, tx?: Tx): Promise<CloseResult> {
    if (input.cost < 0n) throw new LedgerError('bad_amount', 'cost must be >= 0');
    return this.#run(tx, (t) => this.#close(t, input.holdId, input.cost, 'settled', input.meta ?? {}));
  }

  /** Release the full hold (upstream failed before first byte, job failed, timeout...). */
  release(input: { holdId: string; meta?: Record<string, unknown> }, tx?: Tx): Promise<CloseResult> {
    return this.#run(tx, (t) => this.#close(t, input.holdId, 0n, 'released', input.meta ?? {}));
  }

  async #close(t: Tx, holdId: string, cost: bigint, status: 'settled' | 'released', meta: Record<string, unknown>): Promise<CloseResult> {
    const [h] = await t.select().from(holds).where(eq(holds.id, holdId)).for('update');
    if (!h) throw new HoldNotFoundError(holdId);
    if (h.status !== 'open') {
      return { holdId, status: h.status, held: h.amount, charged: h.captured, released: h.released, overage: h.overage, replayed: true };
    }
    const charged = minBig(cost, h.amount);
    const remainder = h.amount - charged;
    const overage = cost - charged;
    const lines: PostingLine[] = [{ ledgerAccountId: h.heldLa, amount: -h.amount }];
    if (charged > 0n) lines.push({ ledgerAccountId: await this.#systemId(t, 'fees'), amount: charged });
    if (remainder > 0n) lines.push({ ledgerAccountId: h.availableLa, amount: remainder });
    if (overage > 0n) {
      lines.push({ ledgerAccountId: await this.#systemId(t, 'treasury'), amount: -overage });
      lines.push({ ledgerAccountId: await this.#systemId(t, 'provider_cost'), amount: overage });
    }
    const res = await this.#post(t, {
      type: status === 'settled' ? 'settle' : 'release',
      idemKey: `close:${holdId}`,
      meta: { ...meta, holdId, cost: cost.toString(), overage: overage.toString() },
      lines,
    });
    await t
      .update(holds)
      .set({ status, captured: charged, released: remainder, overage, finalTxId: res.txId, closedAt: new Date() })
      .where(eq(holds.id, holdId));
    for (const hook of this.#opts.closeHooks ?? []) {
      await hook(t, { holdId, accountId: h.accountId, meta: h.meta, status, held: h.amount, charged });
    }
    if (overage > 0n) {
      try {
        this.#opts.onEvent?.({ kind: 'overage', holdId, overage, meta: h.meta });
      } catch {
        /* never let observability break money paths */
      }
    }
    return { holdId, status, held: h.amount, charged, released: remainder, overage, replayed: res.replayed };
  }

  /** Release open holds past their expiry (crashed workers, abandoned requests). Returns how many were released. */
  async releaseExpired(limit = 500, now = new Date()): Promise<number> {
    const due = await this.db
      .select({ id: holds.id })
      .from(holds)
      .where(and(eq(holds.status, 'open'), lte(holds.expiresAt, now)))
      .orderBy(asc(holds.expiresAt))
      .limit(limit);
    let n = 0;
    for (const { id } of due) {
      const r = await this.release({ holdId: id, meta: { reason: 'expired' } });
      if (!r.replayed) n++;
    }
    return n;
  }

  // ---------------------------------------------------------------- reads

  async balance(accountId: string, tx?: Tx): Promise<UserBalance> {
    const ex = tx ?? this.db;
    const rows = await ex
      .select({ kind: ledgerAccounts.kind, amount: balancesCache.amount })
      .from(ledgerAccounts)
      .innerJoin(balancesCache, eq(balancesCache.ledgerAccountId, ledgerAccounts.id))
      .where(and(eq(ledgerAccounts.ownerType, 'user'), eq(ledgerAccounts.ownerId, accountId)));
    return {
      available: rows.find((r) => r.kind === 'available')?.amount ?? 0n,
      held: rows.find((r) => r.kind === 'held')?.amount ?? 0n,
    };
  }

  async systemBalances(): Promise<Record<SystemAccount, bigint>> {
    const rows = await this.db
      .select({ owner: ledgerAccounts.ownerType, amount: balancesCache.amount })
      .from(ledgerAccounts)
      .innerJoin(balancesCache, eq(balancesCache.ledgerAccountId, ledgerAccounts.id))
      .where(inArray(ledgerAccounts.ownerType, Object.keys(SYSTEM_ACCOUNTS) as SystemAccount[]));
    const out = Object.fromEntries(Object.keys(SYSTEM_ACCOUNTS).map((k) => [k, 0n])) as Record<SystemAccount, bigint>;
    for (const r of rows) out[r.owner as SystemAccount] = r.amount;
    return out;
  }
}
