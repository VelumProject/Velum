export class LedgerError extends Error {
  override name = 'LedgerError';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class InsufficientFundsError extends LedgerError {
  override name = 'InsufficientFundsError';
  readonly ledgerAccountId: string;
  constructor(ledgerAccountId: string) {
    super('insufficient_funds', 'insufficient funds');
    this.ledgerAccountId = ledgerAccountId;
  }
}

export class UnbalancedPostingError extends LedgerError {
  override name = 'UnbalancedPostingError';
  constructor(sum: bigint) {
    super('unbalanced', `posting does not sum to zero (sum=${sum})`);
  }
}

export class HoldNotFoundError extends LedgerError {
  override name = 'HoldNotFoundError';
  constructor(id: string) {
    super('hold_not_found', `hold ${id} not found`);
  }
}

export class IdempotencyConflictError extends LedgerError {
  override name = 'IdempotencyConflictError';
  constructor(key: string) {
    super('idempotency_conflict', `idempotency key ${key} was used for a different operation`);
  }
}
