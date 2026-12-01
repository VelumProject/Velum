import type { Hex, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/**
 * Transaction signer behind an interface. Production wires an HSM/KMS-backed implementation that returns a
 * viem `LocalAccount` built with `toAccount({ address, signTransaction, signMessage, signTypedData })`, so the
 * private key never exists in process memory. Two services hold one each, with disjoint on-chain roles:
 * the sweeper (SWEEPER_ROLE: deposits -> immutable treasury) and the keeper (POSTER / COMMITTER / KEEPER /
 * BUYBACK roles: post roots, commit billing, capped treasury -> burner funding). Neither can redirect deposits.
 */
export interface TxSignerProvider {
  account(chainId: number): Promise<LocalAccount>;
}

/** DEV / TEST ONLY: raw private key from the environment. */
export class LocalKeySigner implements TxSignerProvider {
  readonly #account: LocalAccount;
  constructor(privateKey: Hex) {
    this.#account = privateKeyToAccount(privateKey);
  }
  async account(): Promise<LocalAccount> {
    return this.#account;
  }
}
