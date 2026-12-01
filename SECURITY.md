# Security

This document covers the backend services, contracts and operations. Report vulnerabilities privately to the
operator's security contact. Never open a public issue for one.

## 1. Assets and trust boundaries

| Asset | Where it lives | Worst case if lost |
|---|---|---|
| User deposits (on-chain) | CREATE2 forwarders → immutable `Treasury` (Safe-owned, timelocked) | Theft of funds |
| User balances (credit) | Double-entry ledger in Postgres (`journal_*`, `balances_cache`) | Minting or erasing credit |
| Prompts / completions / media | In flight only; media results client-side encrypted, then deleted after one download | Privacy breach |
| Wallet ↔ account link | `accounts.addr_enc` (envelope-encrypted) + `addr_hmac` (keyed) | De-anonymisation |
| API keys, sessions | HMAC(pepper, token) only | Account takeover |
| Pooled provider keys | `PROVIDER_KEYS` env (gateway + worker) | Provider bill fraud |
| KMS master key / HMAC pepper | KMS or HSM (local key in dev) | Every encrypted field / lookup key |
| Sweeper signer | Sweeper service only | Can only trigger sweeps to the treasury |
| Keeper signer | Keeper service only | Can post roots and commit billing; can fund the burner within daily caps |
| Safe (multisig) | Off-platform signers | Treasury, roles, upgrades (each behind a timelock) |

Trust boundaries:
* the public internet → gateway / API;
* gateway → upstream providers;
* services → Postgres / Redis / S3 / RPC;
* services → chain (two signers);
* operator → admin API (allow-listed wallet + TOTP);
* Safe → contracts.

## 2. Threat model (STRIDE)

| | Threat | Mitigations |
|---|---|---|
| **S**poofing | Forged sign-in | SIWE (EIP-4361): single-use 10-min nonce, domain/URI/chain/expiry checks; EIP-1271/6492 verified on chain; 30 attempts/min per HMAC(IP) |
| | Stolen API key | Key stored as HMAC only, shown once. Per-key cap, RPM/TPM, model and CIDR allow-lists, expiry, rotation with grace, revoke. Suspended accounts → 403 |
| | Fake admin | Wallet allow-list **and** TOTP (replay-protected, lockout); separate cookie; roles owner/operator/viewer. Optional username + password sign-in (`ADMIN_PASSWORD_*`): scrypt hash only, 10 failures per 15 min lock the form, every attempt audited; TOTP stays required unless the operator sets `ADMIN_PASSWORD_TOTP=false`, which makes the password the only factor |
| | Forged attestation (sealed models) | Report signed by a trusted platform root, measurement allow-list, our fresh nonce, max age; fail closed (no route) when invalid or stale |
| | Forged anonymous token | RFC 9474 RSA-PSS verify per token; only active, unexpired issuer keys |
| **T**ampering | Ledger edits | Only `packages/ledger` writes ledger tables (lint-enforced). Journals and audit log are append-only (DB triggers). Every posting sums to zero (library + deferred trigger). `CHECK` floors on balances. Invariant job every 5 min |
| | Double credit / spend under races | Natural idempotency keys (`chainId:tx:log@blockHash`, `close:<hold>`, `promo:<code>:<wallet>`, `split:<epoch>`, …). Guarded `UPDATE … WHERE amount + Δ >= 0`. Key `reserved` bumped in the hold tx. Nullifier PRIMARY KEY. Unique open keeper runs |
| | Reorg rewriting history | Cursor hash check + walk-back to the common ancestor; compensating reversals; credits only after confirmations/finality; re-mined txs credited once |
| | Malicious claim / root on another chain | Indexer pays a claim only if it matches OUR epoch record (chain, account, amount, not paid) |
| | Price manipulation (pay with token, buyback) | TWAP **and** off-chain quote must agree; lower one used; haircut; review threshold. Buyback `minOut` bounded by the TWAP on chain + balance-diff check |
| | Supply-chain tampering | Lockfile `--frozen-lockfile --ignore-scripts`; images and actions pinned by digest/SHA; reproducible image (two builds must match); provenance attestation + SBOM |
| **R**epudiation | "I didn't do that" (admin) | Every admin mutation writes `audit_log` in the same transaction; searchable |
| | Billing disputes | Daily Merkle commitment on chain; any user can verify their receipt with `verifyReceipt` |
| **I**nformation disclosure | Prompts / completions stored or logged | Never stored; pino redaction; no bodies, IPs, UAs or addresses logged (tests assert this) |
| | Identity leaks to providers | Upstream requests are built from an allow-list. No inbound headers forwarded; pooled keys; response scrubbing; optional PII redaction; `/v1/outgoing` preview |
| | Linking users across data | Addresses encrypted; HMACs keyed per purpose; billing receipts use a per-day rotated HMAC; trial/IP keys rotate daily; `/api/status` shows aggregates and volume buckets only |
| | Media result leak | Per-object data key wrapped by KMS + SSE where supported; one download then delete; purge of undownloaded objects after 1 day |
| | Enumeration oracles | Uniform 404 for foreign or unknown ids, receipts and promo codes; promo attempts rate-limited |
| **D**enial of service | Request floods | Redis sliding-window limits per key, account and global; trial pools; body limits |
| | Provider outage | Circuit breaker + weighted fallback before first byte; credit guard; free on failure |
| | Draining the platform | Worst-case hold before any upstream call; overage booked as platform loss and the margin auto-raised; spend caps |
| **E**levation of privilege | Service key compromise | Signers are split: the sweeper can only `sweepMany` to the immutable treasury; the keeper can fund the burner within a rolling 24 h cap. Neither can withdraw. Treasury withdrawals are timelocked and need the Safe |
| | Contract upgrade abuse | Token not upgradeable. UUPS only on Staking / Distributor, upgrades via `TimelockController` (public delay) |
| | Admin overreach | RBAC per endpoint; at least one owner must remain; kill switches are public on `/api/status` |

## 3. Key handling

* **KMS / envelope encryption.**
  * Every sensitive field gets a fresh AES-256-GCM data key, wrapped by KMS and bound to its column with AAD: addresses, TOTP secrets, webhook secrets, anon issuer keys, holder Merkle trees, media data keys.
  * The local KMS is for dev only. Production implements the `Kms` interface with a cloud KMS or HSM.
  * Rotation: new data keys use the new key id; old ones are unwrapped by id.
* **HMAC pepper.** Per-purpose subkeys are derived from it (`addr`, `api_key`, `session`, `ip`, `ua`, `trial`, `promo`, `forwarder`, `receipt`).
  * Rotating it invalidates lookups. Plan it as a migration: dual-read with the old pepper, re-key, then drop the old one.
* **API keys / sessions.** Only HMACs are stored. Session tokens rotate; the previous token stays valid for a short grace window.
* **Signers** (`TxSignerProvider`): `SWEEPER_PRIVATE_KEY` and `KEEPER_PRIVATE_KEY` are dev-only local keys. Production plugs in a KMS/HSM-backed `toAccount`, so the private key never enters process memory.
  * One signer per service, never shared. The gas funder is a separate low-balance wallet.
* **Contract roles.** The Safe holds `DEFAULT_ADMIN`.

  | Role | Holder | Contract |
  |---|---|---|
  | `SWEEPER_ROLE` | sweeper | factory |
  | `POSTER_ROLE` | keeper | distributor |
  | `COMMITTER_ROLE` | keeper | billing |
  | `KEEPER_ROLE` | keeper | burner |
  | `BUYBACK_ROLE` | keeper | treasury, capped |

  Upgrades go through a timelock proposed by the Safe.
* **Anonymous credit issuer keys.** RSA-2048, envelope-encrypted, few, public and long-lived (no per-user keys = no tagging). Nullifiers are purged after a key expires.
* **Secrets in env.** Validated at boot (zod, fail fast). Errors name keys, never values. Never logged.

## 4. What the operator can and cannot see

| Can see | Cannot see |
|---|---|
| Account ids, balances, ledger history, calls metadata (model, tokens, cost, status) for 30 days | Prompts, completions, media content (not stored; media objects are encrypted and deleted after download) |
| Which account owns which deposit forwarder (needed to credit deposits) | Wallet addresses in clear, without the KMS (DB alone shows ciphertext + HMAC) |
| Aggregated provider usage | The end user's identity at the provider (pooled keys, stripped headers) |
| That an anonymous-credit spend happened, its model and cost | Which account an anonymous spend belongs to (blind signatures); timing/amount correlation remains possible |
| Admin actions (audit log, immutable) | — |
| Client IP in memory for CIDR checks, rate limits (as HMAC, rotated daily) | Stored IPs or user agents (only HMACs + a coarse device label) |

Sealed (TEE) models additionally keep the prompt from the **host** (enclave attestation). The gateway itself
still handles plaintext in memory unless the client uses enclave encryption, which is not implemented yet
(see README, Phase 8 gaps).

## 5. Incident runbooks

Always: open an incident, use **kill switches** first, act through audited admin endpoints, and post the
state on `/api/status` (switches with reasons are shown publicly).

### 5.1 Provider outage
1. **Detect.** `gateway_fallbacks_total` and the circuit state rise. `/api/status` shows provider `success_rate_1h` dropping. Users get `502 upstream_unavailable` (free) or `503 circuit_open`.
2. **Contain.** Nothing to do for money: failures before the first byte are free, and mid-stream failures charge only delivered tokens. The breaker already routes around the provider.
3. **Mitigate.** Lower the failing route's weight or disable it (`PUT /api/admin/routes`). Add or enable an alternative route.
4. If no route can serve a model, disable the model (`PUT /api/admin/models/:id enabled=false`) to give clear errors.
5. **Recover.** Re-enable the route. The breaker half-opens with a single probe.
6. **Check.** Compare provider invoices with `calls.provider_cost` for the window.

### 5.2 RPC outage (one chain)
1. **Detect.** Indexer step errors, cursor lag, the indexer heartbeat unhealthy on `/api/status`. The keeper reports `not_ready` epochs.
2. **Contain.** Deposits are not lost, they are only detected late. Holder epochs wait (they need a safe head past the epoch end). Sweeps fail and retry.
3. **Mitigate.** Add a fallback RPC URL to `chains.rpc_urls` (the viem fallback transport) and restart the indexer.
4. If the RPC may serve wrong data (not just be down), pause `deposit_crediting` and `keeper` until a trusted RPC is back.
5. **Recover.** The indexer catches up in batches (idempotent). Unpause. Check `deposits` for the window against an explorer.

### 5.3 Chain reorg
1. **Detect.** The indexer logs `reorg detected and rolled back` with its depth. Reversals appear in the journal (`reversal`).
2. **Automatic handling.** Pending deposits are dropped. Credited deposits are reversed with compensating entries. Re-mined transactions are credited once.
3. If the credit was already spent, the account is **suspended** and `deposit.reorg_unrecoverable` is audited.
4. **Operator.**
   * For each `deposit.reorg_unrecoverable`: contact the user, decide (write-off via an `adjustment` from `treasury`, or keep suspended), then `POST /api/admin/accounts/:id/status`.
   * For a deep reorg (deeper than `confirmations`): pause `deposit_crediting`, raise `chains.confirmations` (or enable `use_finality`), resume.
5. **Check.** `pnpm invariants`. Re-run the holder epoch / billing checks for affected hours; posted roots are immutable, and claims are re-verified against our records.

### 5.4 Signer compromise
* **Sweeper key leaked.** The attacker can only trigger sweeps into the immutable treasury (no theft). They can waste gas.
  1. Pause `sweeps`.
  2. Safe revokes `SWEEPER_ROLE` from the old address and grants it to a new KMS key.
  3. Rotate the gas funder if it was exposed.
  4. Unpause.
* **Keeper key leaked.** Worst cases:
  * posting a bogus root for a future epoch. Claims are still checked against our records, so no credit is paid, but genuine claims for that epoch are blocked;
  * committing a bogus billing root (reputational; detectable because it differs from ours → `conflict`);
  * funding the burner up to the daily cap and triggering buybacks (bounded by `minOut` vs the TWAP).

  Steps:
  1. Pause `keeper`.
  2. Safe revokes `POSTER`, `COMMITTER`, `KEEPER` and `BUYBACK` from the old address and grants them to a new key. Lower the treasury caps to 0 meanwhile.
  3. Look for `holder_epoch.conflict` / `billing.conflict` in the audit log. A conflicting epoch is skipped: post the correct rewards under a new epoch number.
* **Safe signer leaked.** The Safe threshold protects funds; every treasury withdrawal has a public timelock.
  1. Cancel pending withdrawals (`CANCELLER_ROLE`).
  2. Rotate the Safe owners.
  3. Pause contracts if needed.
* **KMS / pepper exposure.**
  1. Pause `gateway` if active abuse is suspected.
  2. Rotate the KMS key and re-wrap data keys.
  3. Plan a pepper re-key migration, revoke all sessions, and ask users to rotate API keys.

### 5.5 Ledger invariant violation
1. **Detect.** `ledger_invariants_ok == 0` and a `LEDGER_INVARIANT_VIOLATION` log with account / tx ids.
2. **Contain.** Pause `gateway`, `deposit_crediting` and `keeper` (stop new postings).
3. **Investigate.** `checkInvariants` lists drifted accounts / unbalanced txs. Journals are immutable, so compare `balances_cache` with the recomputed sum.
4. **Fix.** Fix only via new compensating postings (`adjustment`), never by editing rows. Re-run `pnpm invariants` and unpause.
