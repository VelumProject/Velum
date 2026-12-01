# Gateway monorepo (backend only)

A privacy-first AI inference gateway that users pay for per request with crypto. Product name, ticker and API-key prefix are placeholders,
set via `BRAND_NAME`, `BRAND_TICKER` and `API_KEY_PREFIX` (defaults: `Velum`, `VELUM`, `gw`). The npm scope `@gw/*` is internal only.

## Status: Phase 1 (Foundations) complete

| Area | Where |
|---|---|
| Monorepo (pnpm + turbo, strict TS, Node ≥ 24) | `package.json`, `turbo.json`, `tsconfig.base.json` |
| Local stack (Postgres 16, Redis 7, 2× Anvil, SeaweedFS S3 with a lifecycle rule, mock AI provider + mock TEE, all services; every image pinned by digest) | `docker-compose.yml`, `Dockerfile` |
| Env validation (zod; fails fast, reports which keys are bad but never their values) | `packages/shared/src/env.ts` |
| Money helpers (bigint micro-USD; exact decimal parsing) | `packages/shared/src/money.ts` |
| OpenAI error envelope | `packages/shared/src/errors.ts` |
| KMS interface + local dev KMS, envelope AES-256-GCM, domain-separated HMAC | `packages/crypto` |
| pino logging with key + value redaction, OTel tracing with an attribute scrubber, Prometheus, `/healthz` `/readyz` `/metrics` ops server | `packages/observability` |
| Drizzle schema, migrations, DB triggers (balanced journals, append-only tables, immutable closed holds) | `packages/db` |
| Double-entry ledger (post / transfer / deposit / hold / settle / release / reverse / releaseExpired) + invariant checker | `packages/ledger` |
| Idempotent seed (system accounts, chains, assets, model catalog + prices, mock provider routes, demo deposit) | `packages/seed` |
| Service shells: gateway, api, worker (invariant + expired-hold jobs), scheduler (BullMQ job schedulers), indexer, sweeper, mock-provider | `apps/*` |
| Architecture lint (only the ledger may write ledger tables; no float money; no logging of request bodies) | `scripts/check-boundaries.mjs` |

## Status: Phase 2 (Identity & keys) complete

| Area | Where |
|---|---|
| SIWE (EIP-4361): single-use Redis nonce (10 min); checks domain, uri origin, enabled chainId, version, expiry, notBefore, issuedAt; EOA, EIP-1271 and EIP-6492 signatures through viem | `packages/auth/src/siwe.ts`, `packages/chain` |
| Accounts keyed by HMAC(address); the address is stored only envelope-encrypted | `packages/auth/src/accounts.ts` |
| Cookie sessions: `__Host-` httpOnly Secure SameSite=Lax; token stored hashed; rotation every 15 min with a 60 s grace window; idle 7 d / absolute 30 d; device list; revoke one / others / all | `packages/auth/src/sessions.ts` |
| API keys (see below) | `packages/auth/src/api-keys.ts` |
| Admin: allow-listed wallets (`ADMIN_BOOTSTRAP`) + mandatory TOTP (RFC 6238); every admin action recorded in `audit_log` | `packages/auth/src/admin.ts`, `totp.ts` |
| Console routes `/api/auth/*`, `/api/me`, `/api/sessions*`, `/api/keys*`, `/api/admin/*` | `apps/api/src/routes` |
| Gateway `/v1/*` now requires a valid API key and checks its IP and model allow-lists; it still returns 501 until Phase 3 | `apps/gateway/src/app.ts` |

**API keys:** format `gw_live_` + 43 base62 chars (32 random bytes). Only HMAC-SHA256(pepper) is stored and the key is shown once. Each key has:
- spend cap, RPM/TPM limits (stored now, enforced in Phase 3), expiry
- model allow-list (exact ids or `prefix/*`) and IP CIDR allow-list
- revoke, and rotate with a grace period; `spent` carries over so rotating can't reset the cap

**Cap safety:** `api_keys.reserved` is bumped by a `HoldGuard` in the same DB transaction as the ledger hold. A ledger `CloseHook` moves reserved into spent on every settle, release or expiry, whichever service closes the hold. A DB `CHECK (spent + reserved <= cap)` backstops it.

**CSRF:** every POST/PATCH/DELETE under `/api` must carry an allowed `Origin` (`APP_ORIGINS`).

**Login flow for a frontend:**
1. `POST /api/auth/nonce`
2. Build an EIP-4361 message with `domain=SIWE_DOMAIN` and `uri` in `APP_ORIGINS`.
3. The wallet signs it; `POST /api/auth/verify {message, signature}` sets the cookie.

Admin login uses the same steps on `/api/admin/auth/*`, then `POST /api/admin/auth/totp {code}`. On first login the verify response contains `enrollment.otpauth_uri`, which is shown as a QR code.

## Status: Phase 3 (OpenAI-compatible gateway) complete

| Endpoint | Behaviour |
|---|---|
| `GET /v1/models` | Enabled models with context window, capabilities and current price version |
| `POST /v1/chat/completions` | Streaming and non-streaming, tools, vision, `response_format` (JSON schema) |
| `POST /v1/embeddings` | Held, routed and settled like chat |
| `POST /v1/outgoing` | Shows the exact upstream request (after allow-list, PII redaction, pooled key). Nothing is sent and nothing is charged |
| `POST /v1/trial/session` | Issues a signed free-trial cookie (no wallet) |
| `POST /v1/images/generations`, `/v1/jobs*` | Return 501 until Phase 4 (media job queue) |

### Per-call flow

1. **Auth:** API key, or the trial cookie.
2. **Rate limits:** global RPM, account RPM, key RPM and key TPM, consumed atomically together. TPM counts the worst case at admission.
3. **Model and price:** the model is resolved together with the price version in effect.
4. **Worst-case estimate:** the input is counted with a real tokenizer per model family:
   * o200k BPE for the OpenAI family;
   * o200k × a conservative multiplier for Anthropic and Google, which have no offline tokenizer;
   * tools, JSON schema and images are included.

   The per-model auto-tuned margin is added on top. The output budget is **always sent upstream as `max_tokens`**, so the provider can never generate past what was held.
5. **Route selection:** priority tiers, then weighted random by weight × health. Open circuits are skipped (half-open allows one probe), and routes whose provider credit can't cover the call are refused **before** any money is held.
6. **Hold:** the ledger hold and `api_keys.reserved` move in one transaction.
7. **Privacy:** the upstream request is built from the zod allow-list:
   * `user`, `store`, `metadata` and unknown fields are dropped;
   * no inbound header is ever forwarded;
   * the pooled platform key is used, and PII is redacted when the key has `pii_redaction` on.
8. **Fallback:** on 429, 5xx or network errors, the next route is tried until the first chunk arrives. After that the call is committed to that route.
9. **Response:** responses and stream chunks are rebuilt from an allow-list with our call id and model id. Upstream fingerprints (`system_fingerprint`, upstream ids, `service_tier`) are dropped.
10. **Settle:** in one transaction, the actual cost is captured, the remainder released and the `calls` row written.
    * Overage (actual cost above the hold): the user pays the hold only, the excess is booked `treasury → provider_cost`, a metric fires, and the model's margin is raised.
    * Client disconnect: input plus **only the delivered** output tokens are charged.
    * Upstream failure before the first byte: free. Failure mid-stream: an error event is sent and only delivered tokens are charged.

**Receipts:**
* Non-streaming responses carry the headers `X-<Brand>-Held`, `X-<Brand>-Charged` and `X-<Brand>-Call-Id`.
* Streams carry `Held` and `Call-Id` headers, then end with `: receipt {json}`, an optional usage chunk, and `data: [DONE]`.

### Providers (`packages/providers`)
* **OpenAI-compatible:** generic hosts and the mock provider.
* **Anthropic:** through the official `@anthropic-ai/sdk` 1.14.0 (API version `2026-10-21`).
  * Current Claude models reject sampling parameters and forced tool choice, so `temperature`/`top_p` are dropped and `tool_choice: required` maps to `auto`.
  * JSON schema output goes through `output_config.format`.
  * Parallel `tool_result` blocks are merged into one user turn.
  * Thinking blocks are never exposed; cached input is billed as input.
* **Google:** Gemini `generateContent`, with thought tokens billed as output.
* The async media host arrives with Phase 4.

**Trial:**
* Daily limits per trial id, per HMAC(IP, day), per HMAC(/24 or /48 subnet, day), and a global pool.
* Free-trial models only, output capped at 512 tokens.
* Trial cost is booked `promo → provider_cost`.
* No IP is stored: limiter keys are hashed and expire within 48 h.

## Status: Phase 4 (Media jobs) complete

| Endpoint | Behaviour |
|---|---|
| `POST /v1/jobs` | `{model, prompt, n?, size?, duration_seconds?, voice?, format?}` → `202` + job. Holds `units × unit_price` (images = `n`, video/audio = seconds) |
| `GET /v1/jobs/:id` | Status, progress, held/charged amounts, and a content URL once succeeded. Only the owner (account or trial cookie) can see it |
| `GET /v1/jobs/:id/content` | **One-time** download: the first request atomically claims, decrypts, streams and deletes the object. Later requests get `410 Gone` |
| `DELETE /v1/jobs/:id` | Cancels a queued job and releases its hold |
| `POST /v1/images/generations` | OpenAI shape. Creates a job and waits up to `MEDIA_SYNC_TIMEOUT_MS` (default 60 s). `b64_json` consumes the object, `url` returns the one-time content URL; on timeout it answers `202` with the job |
| `/api/webhooks` (console) | Create (secret shown once), list, enable/disable, delete, and `POST :id/test` |

### How a job runs (`packages/media`, `packages/queue`)

* **Queues:**
  * One BullMQ queue per kind (`media-image|video|audio`), with attempts and exponential backoff.
  * Payloads are removed on completion; final failures go to the `media-dlq` queue (metadata only).
  * The scheduler runs `media-reconcile` every 5 minutes.
* **Privacy:**
  * The prompt never touches Postgres: it travels in the queue payload, envelope-encrypted with KMS.
  * Results are encrypted client-side (per-object data key wrapped by KMS, kept in `jobs.enc_key`) **and** stored with SSE-S3 where the backend supports it (`S3_SSE`). The retention purge deletes anything never downloaded after 1 day; a bucket lifecycle rule is the backstop.
* **Crash safety:**
  * The provider job id is committed right after creation. A retried or resumed attempt keeps polling it instead of paying for a second generation.
  * If the upstream answers 404 (lost the job), it is recreated.
  * Each attempt has its own timeout.
  * If the queue loses a job, the reconciler fails it. If even that never runs, the hold's TTL makes the ledger's expiry sweep release it.
* **Money:**
  * Hold on create, settle on success at the price locked into the job row, and release on failure, timeout or cancel. Each of these is one transaction together with the `calls` row.
  * Trial jobs book their cost as `promo → provider_cost`, with a separate daily media pool (2 per trial, 500 globally).
* **Webhooks:**
  * Events: `job.completed`, `job.failed`, `deposit.credited` (emitter ready for Phase 6), plus `webhook.test`.
  * Delivered via the queue with exponential backoff, up to 8 attempts. An endpoint is auto-disabled after 20 consecutive failed deliveries.
  * Signature header: `X-<Brand>-Signature: t=<unix>,v1=hex(HMAC_SHA256(secret, "<t>.<body>"))`. `verifySignature()` checks it with a 5-minute window.
  * SSRF protection: https only, no credentials in the URL, and private/loopback/link-local/metadata addresses are refused, re-checked **at connect time** (DNS-rebinding safe). Redirects are not followed.
  * Payloads contain ids, status and amounts only.
* **Async media host:** `AsyncMediaAdapter` implements a generic `create → poll → fetch` REST protocol. The mock provider implements it, with failure modes `-flaky`, `-fail`, `-slow`, `-hang` and `-lost`.

## Status: Phase 5 (Smart contracts) complete

All contracts use Foundry and Solidity 0.8.28 (cancun), with OpenZeppelin 5.7.0 from npm. There is no git submodule: `foundry.toml` remaps to `node_modules`.

| Contract | What it guarantees |
|---|---|
| `PlatformToken` | ERC20, Permit, Votes (timestamp clock) and Burnable. Fixed supply minted once; **no owner, no mint, no proxy**. Name and symbol are constructor args (`{{TICKER}}` stays configurable) |
| `DepositForwarderFactory` / `DepositForwarder` | CREATE2 per salt; the address is computable off-chain. Forwarders are deployed lazily by `SWEEPER_ROLE` and can sweep **only to the immutable treasury** (ERC-20 and native). Full contracts rather than clones, so 2300-gas `transfer()`s keep working |
| `Treasury` | Safe is the admin. Every withdrawal is request → timelock (1–30 days) → execute, and cancellable. The only fast path is buyback funding, capped per rolling 24 h and payable only to the configured burner |
| `StakingVault` (UUPS) | Lock tiers 0/30/90/180 days with ×1.0/1.25/1.5/2.0 weight; cooldown on unstake. TWAB checkpoints (cumulative weight·seconds), so a flash stake earns 0. Withdrawals work while paused. Upgrades go through a `TimelockController` |
| `MerkleCreditDistributor` (UUPS) | Per-epoch immutable roots. `claim` emits `Claimed` for the indexer (credit, not cash). Anyone or a relayer may submit; `claimMany` skips claims that were already made |
| `BuybackBurner` | Swaps through a UniV2-style router. `minOut` must be within `maxDeviationBps` (≤ 20%) of the TWAP quote **and** the output is measured by balance difference. Everything received is burned. `burnHeld()` covers pay-with-token |
| `BillingCommitment` | `commit(epoch, root, totalCalls, totalUsdMicro)` once per epoch. `verifyReceipt(...)` lets anyone check that a receipt was included |
| `PaymentRouter402` | Account-less pay-per-request. EIP-3009 `receiveWithAuthorization` uses **nonce = requestId**, so a payment is bound to exactly one request and can't be front-run. No EIP-2612 permit path (a permit does not bind the request, so a settler could pull leftover allowance). Funds go straight to the treasury |

Pausable and AccessControl are on every contract that holds or moves value. UUPS is used only for the staking vault and the credit distributor.

**Testing:**
* 68 Foundry tests (unit, fuzz with 512 runs, and invariant suites with 128 runs × depth 64):
  * staking: solvency, total weight equals active positions, user weights sum to the total;
  * forwarders: deposits are conserved.
* Coverage: **100% lines, statements, branches and functions** on all 8 contracts (`pnpm contracts:coverage`).
* `.gas-snapshot` is committed. `forge lint` is clean; intentionally excluded lints are documented in `foundry.toml`.

**Cross-language checks:** `packages/chain/test/onchain.test.ts` starts Anvil, deploys the compiled contracts with viem, and proves:
* TS-built Merkle trees (`@openzeppelin/merkle-tree`) verify on chain, for both billing receipts and credit claims through the proxy;
* off-chain CREATE2 predictions equal `computeAddress`.

**Deploy:** `script/Deploy.s.sol` writes `contracts/deployments/<chainId>.json`; `packages/chain` loads it with `loadDeploymentFile`. On local chains it deploys mocks for the stablecoin, router and oracle. On other chains `SAFE`, `STABLE`, `DEX_ROUTER` and `TWAP_ORACLE` are required. `contracts/deployments/31337.json` comes from a real run against Anvil.

```bash
pnpm contracts:build      # forge build + regenerate packages/chain/src/abis.ts
pnpm contracts:test       # forge test (unit + fuzz + invariant)
pnpm contracts:coverage
anvil &  pnpm contracts:deploy:local
```

## Status: Phase 6 (Indexer, deposits, sweeper) complete

`packages/onchain` holds the logic; `apps/indexer` and `apps/sweeper` are thin runners.

* **Deposit addresses.** One CREATE2 forwarder per account, salt = `keccak256(HMAC('forwarder', accountId))`. The address is predicted off-chain and the forwarder is deployed lazily by the sweeper. `GET /api/deposits/addresses` assigns idempotently; `GET /api/deposits` lists history.
* **Indexer (`ChainIndexer.step`).**
  * Single writer per chain through a lease row in `chain_leases` (fenced by holder and expiry).
  * Reorg detection: the cursor's stored hash is compared with the canonical hash. On mismatch it walks back over `chain_blocks` to the common ancestor and rolls back everything above it.
  * ERC-20 `Transfer` logs to known forwarders become `deposits` (ref = `chainId:txHash:logIndex`). The end header is read before and after `getLogs`, so a reorg mid-scan is retried.
  * Credit after `confirmations` blocks (or the `finalized` tag when `useFinality`), re-checking the canonical hash first.
  * Ledger idempotency keys include the block hash (`ref@blockHash`). A transaction re-mined in another block after a reorg is credited exactly once, and the earlier credit is reversed exactly once.
  * Deposits above the asset's `reviewThresholdUsd`, or with no agreed price, go to `review` (admin approval via `approveDeposit`).
  * Reorg of a credited deposit → compensating reversal. If the credit was already spent, the account is **suspended** (API keys get 403 `account_suspended`) and an audit entry is written.
* **Pricing.** Stables at peg. Other tokens need the on-chain TWAP and the off-chain source to agree within `maxDeviationBps`; the lower price is used.
* **Mirrors.** Staking events (owner stored as HMAC only), Merkle claims (credit `holder_pool → user`; an underfunded pool sends the claim to review) and buyback/burn records.
* **Sweeper.** BullMQ job `sweep-all` from the scheduler. It is the only signer that can move deposits.
  * `factory.sweepMany` runs in batches above `SWEEP_MIN_USD`.
  * The gas funder tops up the sweeper when it runs low.
  * `SWEEP_DRY_RUN` plans without sending.
  * Every sweep is recorded in `sweeps` and `audit_log`.
* **Tests:** 14 against a real Anvil (`ANVIL_BIN`), covering every path above plus `checkInvariants` after each scenario. A mutation test (dropping the block hash from the idempotency key) is caught by the re-mine test.

## Status: Phase 7 (Token economy & epochs) complete

`packages/economy` holds the logic. The new `apps/keeper` service runs it from the `keeper-tick` BullMQ job; the scheduler enqueues that job every `KEEPER_EVERY_MS`. Every step is keyed by epoch or run, so ticks are safe to repeat or run concurrently.

* **Revenue split (hourly, `epoch = floor(unix/3600)`).**
  * Revenue is everything booked into `fees` during the hour. One `revenue_split` journal tx moves it to `provider_cost`, `treasury`, `burn_reserve` and `holder_pool` (`REVENUE_SPLIT_BPS`, which must sum to 10000).
  * The provider bucket is at least the hour's actual `calls.provider_cost`, capped at revenue. Rounding dust goes to the treasury.
  * Closed only after `EPOCH_GRACE_MS`, so late-committing settles land in the right hour. A fast-check property test checks that the buckets always sum to revenue.
* **Holder-credit epochs (hourly).**
  * Weight = `cumulativeAt(end) - cumulativeAt(start)` from the StakingVault TWAB checkpoints, which already include the lock multiplier. This gives weight-seconds summed over all chains.
  * Reads are pinned to a safe block past the epoch end, and the indexer must also be past it.
  * Minimum average weight: `HOLDER_MIN_WEIGHT_TOKENS`, plus an optional USD minimum.
  * Pool = `min(HOLDER_POOL_MAX_USD, holder_pool − all unclaimed rewards)`, so the system never promises credit the ledger doesn't hold.
  * Rewards are pro-rata with floor rounding. The Merkle tree is stored **envelope-encrypted**, because it contains addresses.
  * The root is posted on **one** home chain (`ECONOMY_HOME_CHAIN_ID`). Posting is idempotent; a different root already on chain marks the epoch `conflict`.
  * Rewards up to `HOLDER_AUTO_CLAIM_MAX_USD` are claimed by the keeper's gasless relayer (`claimMany`). Larger ones use `GET /api/rewards/:epoch/claim` (proof + calldata).
  * Either way, credit arrives only through `Claimed` → indexer → ledger.
  * The indexer pays a claim only if it matches **our** record: epoch posted on that chain, account and amount equal, not already paid. Otherwise the claim goes to review and is audited.
* **Buyback (`BuybackKeeper.buyback`).** Runs when `burn_reserve ≥ BUYBACK_THRESHOLD_USD`:
  1. `Treasury.fundBuyback` (capped per day, pays only the burner).
  2. `BuybackBurner.buyback`, with `minOut` = TWAP quote − `BUYBACK_SLIPPAGE_BPS`.
  3. Ledger posting `burn_reserve → treasury`, made once, after the burn.

  Runs are persisted `planned → funded → done`, with at most one open run per chain (unique partial index).
  * After a crash, funds already sitting in the burner are detected, so the run is never funded twice.
  * A failed swap keeps the run `funded` and retries; nothing is lost.
* **Pay with {{TICKER}}.**
  * Token deposits are credited at the agreed TWAP/off-chain price minus `assets.haircut_bps` (seed: 5%). Payments above `review_threshold_usd` go to manual review.
  * With `TOKEN_PAYMENT_ROUTE=burn`, swept payments go through the new capped `Treasury.fundBurn` and then `burnHeld()`. Each payment is burned once (`deposits.burn_run_id`). With `treasury`, they are kept.
* **Billing commitment (daily).**
  * The Merkle root covers every settled (`ok` / `client_aborted`) account call of the day and is committed to `BillingCommitment`.
  * Receipts live in `billing_receipts`, which outlives the 30-day `calls` purge. Their account HMAC is **rotated per day**, so receipts of one account are unlinkable across days.
  * `GET /api/receipts/:callId/proof` returns a proof only for the signed-in owner; anything else is 404. The proof verifies on chain with `verifyReceipt`.
* **Contract change:** `Treasury.configureBurn` / `fundBurn`, a capped path that pays only the burner, with the same rolling-24 h cap as buyback funding. Coverage is still **100%** (69 Foundry tests).
* **Tests:** 10 in `packages/economy`. 8 run on real Anvil, covering:
  * revenue split math and idempotency;
  * TWAB fairness (3:1 for 1 h × 1.0 vs 10 min × 2.0; a 2-second flash stake gets nothing);
  * root posting, self-claim plus relayed claim, each credited once;
  * pool vs unclaimed rewards;
  * billing proofs verifying on chain (including after the calls purge) and tampered proofs failing;
  * buyback, including crash resume and a broken-oracle retry;
  * token payment with haircut, sweep and burn;
  * the keeper tick.

  A mutation test ("pool ignores unclaimed rewards") is caught.

## Status: Phase 8 (Verifiable privacy & sealed models) complete

* **`GET /api/status`** (public, aggregate-only, cacheable 15 s), built by `packages/transparency`:
  * build git SHA and image digest (`IMAGE_DIGEST` is injected at deploy, because an image can't contain its own digest);
  * contract addresses per chain;
  * per-service health from `service_heartbeats`: instances, healthy count, and whether every instance runs the published build;
  * per-model 24 h success rate, with volume shown only in buckets (`0`, `1-9`, `10-99`, …) so a quiet model's usage can't be watched;
  * provider availability (enabled + routed + 1 h success rate), **never balances**;
  * retention evidence per table: policy days, row count, oldest age, `within_policy`, plus the last purge run;
  * the anonymous-credit issuer keys.
* **Retention purge** (`RetentionPurger`, a worker job enqueued every `RETENTION_EVERY_MS`):

  | Data | Deleted after |
  |---|---|
  | `calls` | 30 days, but never before its day is in a billing commitment (receipts are copied there first) |
  | ended sessions / admin sessions | 7 days |
  | trial jobs | 1 day |
  | jobs | 30 days |
  | never-downloaded job objects | 1 day |
  | webhook deliveries | 30 days |
  | nullifiers of expired anon keys | when the key expires |

  Deletes run in bounded batches. Each run is recorded in `ops_runs` and in the metrics `retention_purge_runs_total`, `retention_purged_rows_total{table}`, `retention_purge_last_{run,success}_timestamp_seconds`. Journal and audit tables are immutable and never purged.
* **Reproducible builds.**
  * `scripts/pin-images.mjs` resolves every image (including the Dockerfile `# syntax=` frontend) to its registry digest through the public v2 API and rewrites `Dockerfile` / `docker-compose.yml`. `--check` runs inside `pnpm lint`, so an unpinned or stale reference fails the build.
  * The Dockerfile installs with `--frozen-lockfile --ignore-scripts`, fixes timestamps with `SOURCE_DATE_EPOCH`, and is built with `rewrite-timestamp=true`.
  * `.github/workflows/release.yml` builds twice without cache and **fails if the digests differ**. It then pushes, attests provenance plus an SBOM, and publishes `build-manifest.json` (`git_sha`, `image`, `digest`). Actions are pinned to commit SHAs.
* **Sealed models (TEE).**
  * A `tee` provider must serve `GET /attestation?nonce=…`: a report binding platform, measurement and enclave key to our fresh nonce, signed by the platform root.
  * `AttestationService` verifies the report (via the `AttestationVerifier` interface; the Ed25519 reference/mock verifier ships) against the root, the measurement allow-list, the nonce and its freshness. It caches the result for `ATTESTATION_MAX_AGE_S` and re-attests inline, single-flight.
  * A sealed model is routed **only** to `tee` routes with a `valid` attestation. A stale (can't re-attest), invalid or missing attestation gives 503 `attestation_unavailable` before any hold and before anything is sent.
  * `GET /v1/attestation/:model` (public) returns the verified reports and the policy, so clients can check them themselves.
* **Anonymous credits (stretch), `packages/anon`.**
  * RFC 9474 RSABSSA-SHA384-PSS-Randomized, implemented on bigint. Finalized tokens are standard RSA-PSS signatures and are **verified by Node's own RSA-PSS verifier**, which independently checks the math.
  * `POST /api/anon/issue` debits `n × denomination` (user → `anon_pool`) and blind-signs.
  * On `/v1` the client sends `X-Anon-Tokens` (chat, embeddings and outgoing preview only). Tokens are verified and nullifiers (`H(msg)`) reserved in Redis (atomic Lua) and in Postgres (PRIMARY KEY, authoritative).
  * The token value must cover the worst case, otherwise 402.
  * On settle: cost goes `anon_pool → fees`; change comes back as blind signatures over client-supplied `X-Anon-Change` messages (header or SSE receipt); value below one denomination is dust and goes to fees.
  * A call that charged nothing (validation error, 402, upstream failure) releases its nullifiers, so the tokens stay spendable.
  * Calls are recorded with `source='anon'`, no account and no key.
* **Tests (all green; 230 TS tests).**
  * `packages/anon` (7): blind-signature correctness and blindness, issue/spend/change/dust accounting, double spend including 5 concurrent replicas, release, forged/expired tokens.
  * `packages/transparency` (3): purge windows, billing hold-back, idempotency, metrics; status content and that no balances or RPC URLs leak.
  * Gateway (6 new): TEE-only routing, misrouted sealed model refused, bad measurement → invalid, attestation down → stale → refused, anon pay + change (JSON and SSE), double spend, release on 402/502/400.
  * API (1 new): public status, issuance.
  * Mutation tests: removing the TEE filter, and removing the anon release, are each caught.

## Status: Phase 9 (Console API) complete

All endpoints are documented in **`GET /api/openapi.json`** (OpenAPI 3.1). The document is generated from the same zod schemas the handlers parse with, collected through a Fastify `onRoute` hook. A test fails if any `/api` route has no documentation.

| Area | Endpoints |
|---|---|
| Account | `GET /api/me`, `GET /api/sessions`, `DELETE /api/sessions/:id`, `POST /api/sessions/revoke-all` |
| Keys | `GET/POST /api/keys`, `GET/PATCH/DELETE /api/keys/:id`, `POST /api/keys/:id/rotate` |
| Usage | `GET /api/usage?group_by=day,model,key&format=csv`; `GET /api/activity?before=<cursor>` (net balance changes, holds hidden, meta keys allow-listed) |
| Deposits | `GET /api/deposits/addresses`, `GET /api/deposits` |
| Token | `GET /api/staking` (positions, TWAB share, projected hourly credit), `GET /api/rewards`, `GET /api/rewards/:epoch/claim` (proof + ABI calldata) |
| Billing | `POST /api/promo/redeem`, `GET /api/receipts/:callId/proof`, `POST /api/anon/issue` |
| Webhooks | `GET/POST /api/webhooks`, `PATCH/DELETE /api/webhooks/:id`, `POST /api/webhooks/:id/test` |
| Admin (role-checked, all audited) | `GET /api/admin/models`, `PUT /api/admin/models/:id`, `POST /api/admin/models/:id/prices` (new version only; old ones never edited; future `effective_from` schedules); `GET /api/admin/providers`, `PUT /api/admin/providers/:id`, `PUT /api/admin/routes`; `GET /api/admin/review`, `POST /api/admin/deposits/:ref/approve\|reject`, `POST /api/admin/accounts/:id/status`; `GET/POST /api/admin/promo`, `PATCH /api/admin/promo/:id`; `GET /api/admin/pauses`, `PUT /api/admin/pauses/:name`; `GET /api/admin/audit`, `GET /api/admin/audit/search?action=<prefix>&target=` |

* **Promo codes.**
  * Codes are stored as HMAC only and shown once.
  * Redemption is atomic: a capped counter (`redeemed < max` plus a CHECK), one redemption per wallet (PRIMARY KEY `code + addr_hmac`, and a unique-violation race maps to 409), and the ledger posting `promo → user`.
  * Sybil rules (all optional):
    * `min_tx_count` (wallet nonce);
    * `min_wallet_age_days` (first outgoing tx, found by a binary search over historical nonces; `RpcWalletReputation`);
    * `account_created_before_code`.

    Rules fail closed when chain data is unavailable.
  * Unknown, disabled and expired codes all answer the same 404. Each account gets 10 attempts per hour.
* **Kill switches.**

  | Switch | Checked by |
  |---|---|
  | `gateway`, `trial`, `anon_credits` | gateway |
  | `deposit_crediting` | indexer (deposits are still detected; credits resume when unpaused) |
  | `sweeps` | sweeper |
  | `keeper` | keeper (epochs close later) |
  | `promo` | api |

  Switches are cached for 5 s, flipped through an audited admin call, and shown publicly on `/api/status`.
* **Deposit review.** `approveDeposit` / `rejectDeposit` were extracted from the indexer, so the admin API and the indexer share one audited path.
* **SIWE brute-force limit.** `/api/auth/*` and `/api/admin/auth/*` allow 30 attempts per minute per HMAC(IP, day). The raw IP never reaches Redis.
* **CSV export.** RFC 4180 quoting, and formula injection is neutralised (cells starting with `= + - @` get a leading `'`, numbers excepted).
* **Tests (all green; 240 TS tests).**
  * `apps/api/test/console.test.ts` (7): OpenAPI completeness and shape; usage grouping and CSV; activity paging; staking/rewards/claim calldata; promo (cap, per-wallet, sybil rules, uniform 404, rate limit, pause); admin catalog, prices, routes, review, status, pauses, audit search; SIWE limit.
  * Onchain (+2): RPC wallet reputation on Anvil; `deposit_crediting` pause.
  * Gateway (+1): `gateway` and `anon_credits` pauses.

## Status: Phase 10 (Quality gate) complete

| Gate | How | Where |
|---|---|---|
| Unit + integration | Vitest everywhere. `pnpm test:integration` starts **Postgres 16, Redis 7 and an S3 server with Testcontainers** (digest-pinned images) and runs every suite against them. Conformance tests make the Redis/BullMQ/S3 drivers satisfy the same contract as the in-memory ones (rate limiter, circuit breaker, SIWE nonces, anon nullifiers, job queue, object store) | `scripts/test-integration.mjs`, `*/test/*conformance*`, `packages/queue/test/drivers.test.ts` |
| Chain | Anvil-backed suites (indexer, sweeper, economy, wallet reputation) | `packages/onchain`, `packages/economy` |
| Contracts | Foundry unit / fuzz / invariant, **100% coverage gate**, `forge fmt --check`, gas snapshot, Slither (`fail-on: medium`) | `contracts/`, CI `contracts` job |
| End to end | `pnpm e2e`: SIWE sign-in → mUSD deposit on Anvil → indexer credit → API key → streamed chat → settle → media job → one download (2nd = 410) → stake → hourly epoch from on-chain TWAB → claim with API calldata from the wallet → credit → daily billing commitment → **receipt proof verified by the contract** → ledger invariants. Through the real HTTP APIs; 10 steps, ~3 s | `apps/e2e` (also a test) |
| Load | `apps/gateway/test/load.test.ts`: N concurrent streams (500 on Linux/CI) + 10% clients aborting mid-stream. Checks no open holds, `reserved = 0`, each account charged exactly the sum of its calls, and invariants hold. `load/chat-stream.js` (k6) is the same scenario against a deployed stack, followed by `pnpm invariants` | gateway tests, `load/` |
| Security | `SECURITY.md`: assets and boundaries, STRIDE, key handling, operator visibility, runbooks (provider outage, RPC outage, reorg, signer compromise, invariant violation) | `SECURITY.md` |
| CI | `.github/workflows/ci.yml`: lint (boundaries + image pins), ABI freshness, typecheck, integration tests (+e2e, 500-stream load), contracts gate + Slither, reproducible image build. `release.yml` pushes the image, attests provenance and publishes `{git_sha, image, digest}` | `.github/workflows/` |

```bash
pnpm check                  # lint + typecheck + all tests (PGlite, in-memory drivers; Anvil suites if ANVIL_BIN/anvil)
pnpm test:integration       # same, on real Postgres/Redis/S3 via Testcontainers (needs Docker)
pnpm e2e                    # the end-to-end flow, printed step by step
pnpm contracts:test && pnpm contracts:coverage
GATEWAY_URL=… API_KEYS=… pnpm load && DATABASE_URL=… pnpm invariants
```

Found and fixed while building the gate:
* `RpcWalletReputation` read a viem-cached block height and missed recent wallet activity.
* The gateway now listens with `backlog: 4096` (a 500-stream burst overflowed Node's default accept queue).

## Web app (`apps/web`)

Vite + React 19 + viem. No UI framework and no third-party CDN: fonts are self-hosted through @fontsource (Inter Tight, Instrument Sans, Instrument Serif, Space Mono; all OFL).

**Visual language.** Dark pixel-night editorial style (general direction taken from runwisp.xyz), with Velum's own palette:
* slate canvas `#1e2126` and near-white `#f2f3f5`, both taken from the Velum logo artwork;
* lilac `#c9b8ff` and rose `#f3a6c0` accents in two-tone headlines and the primary action;
* square corners and a full-width top bar;
* light, tightly tracked Inter Tight headlines and big Instrument Serif numerals;
* square-bullet mono labels.

**No third-party branding, copy text or assets are reused.** All text describes this product. The logo and hero are our own:
* **Logo:** three curved blades, from the logo artwork supplied by the project owner. It was traced to vector from the source image: the path data lives in `src/brand-mark.ts`. Brand files are in `public/brand/`:
  * `velum-mark.svg` (light mark);
  * `velum-mark-dark.svg` (dark mark);
  * `velum-icon.svg` (icon on the slate background);
  * `velum-512.png` and `velum-1024.png` (token or listing icons, padded for circular crops).

  `public/favicon.svg` uses the same mark.
* **Hero:** generated in code, a night sky with twinkling stars, a planet crossed by drifting veil bands, and violet mist, with Bayer dithering on the lit elements only. It respects `prefers-reduced-motion`. The free-trial playground sits directly in the hero.

**Pages.**
* `/` landing. Live numbers from `/api/status`: models, 24 h success, retention, chains, build. Also:
  * a free-trial playground (`POST /v1/trial/session`, no wallet);
  * SDK samples (curl / Python / Node / outgoing preview);
  * a banner while any kill switch is on;
  * scroll reveal (off under `prefers-reduced-motion`).
* `/status` public status: services, retention evidence, providers, contract addresses, pause switches.
* `/console`: SIWE sign-in with any EIP-1193 wallet, then:
  * Overview (balance, activity, promo codes);
  * **Playground**: pay with an API key, anonymous credits or the free trial. Covers chat (SSE stream, stop, receipt), embeddings, image jobs (poll and a one-time download) and the outgoing preview. Sealed models show the TEE attestation verdict.
  * API keys (create, show-once, rotate, revoke, plus **settings**: cap, rpm/tpm, expiry, model and IP allow-lists, PII redaction);
  * Usage (by day / model / key, CSV);
  * Activity (cursor paging);
  * **Receipt proofs**: Merkle proof lookup, plus `verifyReceipt` called on chain from the browser;
  * Deposits (forwarder address per chain + history);
  * **Anonymous credits**: RFC 9474 blind signing done in the browser (WebCrypto + BigInt). The server only sees blinded values. Tokens are kept in local storage with backup and import; change from a call comes back as new tokens.
  * Staking & rewards (tier selection, approve + stake, unstake / withdraw per position, claim);
  * Webhooks (show-once secret, test, enable / disable);
  * Sessions.
* `/admin`: allow-listed wallet SIWE, then TOTP (enrollment shows the secret and otpauth URI). Menus are hidden by role, and the server checks the role again on every call. Pages:
  * review queue (approve with a USD override, or reject with a reason);
  * models and versioned prices (history, scheduled versions);
  * providers and routes;
  * promo codes (show-once code, sybil rules, enable / disable);
  * kill switches (reason required);
  * account suspend / reactivate;
  * admins (role, disable, reset TOTP);
  * audit-log search with diffs.

**Same origin.** The console calls the API on the same origin: session cookie is SameSite=Lax and the CSRF check reads `Origin`. In dev, Vite proxies `/api` → :8081 and `/v1` → :8080. In production, serve `apps/web/dist` and the API behind one origin. The brand comes from `VITE_BRAND_NAME` / `VITE_BRAND_TICKER` (see `apps/web/.env.example`).

```bash
pnpm dev:stack     # whole backend locally: Anvil + PGlite + API :8081 + gateway :8080 + mock provider + indexer loop
pnpm dev:web       # http://localhost:3000
```

Without a browser wallet, the dev build offers a few helpers on the local Anvil chain:
* a throwaway **dev wallet**;
* "mint test mUSD" on Deposits;
* a 1,000 test-token faucet on Staking;
* sign-in as the local bootstrap admin (public Anvil key #1), with a TOTP fill button.

They exist only while `pnpm dev:stack` runs (it writes `apps/web/public/devstack.json`) and never ship in a production build.

**Verified in the browser** against the real API:
* SIWE sign-in;
* mint → indexer credit ($25 shown);
* keys: create (show-once), then settings saved (cap, rpm, model allow-list);
* usage, activity, sessions, live status, mobile layout;
* landing free-trial chat with a receipt;
* anonymous credits: 10 × $0.10 issued with browser-side blinding, then spent on the sealed model with a valid attestation;
* staking: faucet → approve + stake (30-day tier) → position indexed;
* admin: SIWE + TOTP enrollment and login, review queue, models (price v2 published), pause on/off, promo create, admins, audit.

**Gaps.**
* The bundle is about 160 kB gzip, mostly viem. It could be code-split per route.
* No chain-switch flow; the wallet must already be on the right chain.
* Anonymous-credit change is rounded down to whole tokens: a $0.10 token spent on a $0.00006 call returns no change.

## Run

```bash
docker compose up --build          # infra + migrate/seed + all services
# gateway :8080, api :8081, mock provider :8090, ops/metrics :9464 inside each container
```

Without Docker:

```bash
pnpm install
pnpm check                          # lint + typecheck + tests (PGlite, no services needed)
TEST_DATABASE_URL=postgres://gw:gw@localhost:5432/gw pnpm test   # same tests against real Postgres (true parallelism)
DATABASE_URL=... pnpm db:migrate && DATABASE_URL=... KMS_LOCAL_MASTER_KEY=... HMAC_PEPPER=... pnpm db:seed
pnpm db:generate                    # after schema changes (drizzle-kit)
```

## Ledger model

* Amounts are bigint micro-USD, stored as `NUMERIC(38,0)`. The column codec refuses JS numbers.
* Each user has two ledger accounts, `available` and `held`. System accounts:
  * `treasury`: contra account for external money; may go negative.
  * `fees`: revenue.
  * `provider_cost`: overage losses.
  * `promo`, `holder_pool`, `burn_reserve`.
* Every operation is one `journal_tx` with a unique `idem_key` and entries that sum to 0.
  * The library checks the sum before posting.
  * A deferred constraint trigger checks it again at commit.
  * `journal_tx`, `journal_entries` and `audit_log` reject UPDATE, DELETE and TRUNCATE.
* `balances_cache` is updated in the same transaction with a guarded
  `UPDATE … SET amount = amount + Δ WHERE NOT floor_zero OR amount + Δ >= 0`. Rows are locked in account-id order, so there are no deadlocks.
  A `CHECK (NOT floor_zero OR amount >= 0)` backstops this: no overdraft even under races or buggy callers.
* `hold → settle(cost)` captures `min(cost, hold)` into `fees` and releases the rest. Any excess is booked `treasury → provider_cost`, and an `overage` event is emitted.
  Closing a hold twice (settle or release, concurrently or not) applies once; later calls return the stored outcome.
* `hold({ guards })` runs callbacks inside the hold transaction. Phase 2 uses this to increment `api_keys.reserved` atomically against the spend cap.
* Passing an outer `tx` runs the operation in a SAVEPOINT, so a failed hold never leaves partial effects in the caller's transaction.
* `checkInvariants()` runs read-only in a REPEATABLE READ snapshot. It recomputes from the journal: global sum = 0, per-tx sums, cache vs. recomputed, negative floor accounts, and held balances vs. open holds.
  The worker runs it every 5 min (scheduled by the scheduler) and exports `ledger_invariants_ok`, `ledger_drift_accounts`, and related metrics. A violation also logs `LEDGER_INVARIANT_VIOLATION`.

## Decisions & trade-offs

* **PGlite for default tests.** PGlite is real Postgres compiled to WASM, running in-process. Triggers, CHECKs, NULLS NOT DISTINCT and REPEATABLE READ all behave as in Postgres, so `pnpm test` needs no Docker.
  It is a single connection, though: concurrency tests there only interleave at transaction boundaries. True parallel races run against real Postgres with `pnpm test:integration` (Testcontainers; always in CI).
* **`fees` is a hot row.** Every settle locks it. The 500-stream load test passes with it. If k6 on real Postgres shows contention at higher rates, shard system accounts (`fees#0..n`) or roll revenue up asynchronously.
* **The invariant job does a full scan.** It reads all of `journal_entries`. Later: per-account checkpoints at a journal-id watermark.
* **Reversals can be refused.** `reverse()` of a deposit whose credit was already spent fails with `InsufficientFundsError`. Phase 6 decides the policy (debt state + account freeze).
* **tsx at runtime, no build step.** Workspace packages export `src/*.ts` and services run with `tsx`; TypeScript 7 typechecks only. Phase 8 (reproducible builds) may switch to a bundled `dist`.
* **System accounts are created by the seed.** Money paths only read them (`ensureSystemAccounts()` at deploy).

## Known gaps → next phases

* Phase 4 production drivers (`BullQueue`, `S3ObjectStore`) are covered by conformance tests that run against real Redis / S3 under `pnpm test:integration` (CI). They were not run on the authoring machine (no Docker).
* Phase 5:
  * Slither runs in CI (`fail-on: medium`); it was not run on the authoring machine (no Python).
  * Explorer verification needs real-chain API keys.
  * Tests use an in-repo `test/utils/TestBase.sol` (cheatcode interface + assertions) instead of forge-std. Git isn't available, and the npm `forge-std` is a stale 2022 package.
  * The mock DEX/oracle stand in for real UniV2/V3 adapters. A production TWAP adapter is still to be chosen per chain.
  * Contracts are unaudited.
* Media results are buffered in memory (capped at 200 MB per object); streaming upload/download is a later optimisation.
* Real image/video/audio providers each need their own `MediaAdapter`. Only the generic async protocol exists today.
* `max_tokens` is sent to OpenAI-compatible hosts. Reasoning models that require `max_completion_tokens` need a per-provider flag.
* The Anthropic and Google adapters are tested against local servers that emulate their wire formats, not live APIs. No real provider keys were used.
* Provider credit balances (`provider_balances`) have to be filled by hand until the scheduler job lands.
* The estimator margin never decreases automatically, and there is no admin endpoint to lower it yet (change `estimator_margins` directly).
* The contract-wallet (EIP-1271/6492) path is tested against a mock RPC; the E2E signs in with an EOA on Anvil.
* The Redis nonce store is covered by the nonce conformance test (runs with `TEST_REDIS_URL`).
* `viem` is pinned to 2.58.6 because pnpm's minimum-release-age policy rejects releases under 1 day old. The mock provider already supports deterministic chat (streaming and non-streaming) and embeddings, plus failure modes (`*-fail-500`, `*-fail-429`, `*-slow`).
* Phase 1 tables cover accounts, the ledger, audit, chains/assets and the catalog/providers. Other tables in the spec (calls, jobs, deposits, stakes, epochs…) arrive with their phases.
* Phase 6:
  * Only ERC-20 deposits are detected. Native-coin deposits to forwarders are swept but not credited.
  * The indexer service has no off-chain price source wired in yet, so non-stable deposits go to review.
  * The signer is a local key behind `TxSignerProvider`. A KMS/HSM signer is an interface only.
  * The `finalized`-tag path (`useFinality`) is not tested (Anvil does not finalize independently).
  * The BullMQ path of the sweeper and the Docker `contracts-deploy` service have not been run here. `contracts-deploy` needs `pnpm install` on the host first.
* Phase 7:
  * Economy parameters (split bps, pool cap, thresholds) come from keeper env; they are not editable through the admin API.
  * The keeper has no off-chain token price feed wired in, so the holder USD minimum falls back to the token minimum (logged).
  * Proofs rebuild the day's tree from `billing_receipts` (in-memory LRU of 8 days). For very large days, persist tree layers instead.
  * Weights are read with one RPC call per staker per chain (no Multicall3 on Anvil). Batch them with multicall on real chains.
  * The holder pool is denominated in USD credit. Rewards are platform credit, not tokens, as the spec requires.
  * The keeper BullMQ path and the Docker `keeper` service have not been run here (no Redis or Docker); the logic is tested directly.
  * `contracts/deployments/31337.json` predates `configureBurn`. The addresses are unchanged, but redeploy locally to get the burn wiring.
* Phase 8:
  * **MinIO was replaced by SeaweedFS** in docker compose: MinIO's community images are no longer publicly pullable (both Docker Hub and quay.io answer 401).
    * SSE-S3 is off in dev (`S3_SSE=none`). Objects are still client-side AES-256-GCM encrypted. Set `AES256` on any backend that supports it.
    * The SeaweedFS and bucket-init setup has not been run here (no Docker).
  * The reproducible-build workflow has not run yet (needs GitHub Actions). The two-build digest gate is the proof once it does.
  * Real TEE verifiers (SEV-SNP, TDX, Nitro, NVIDIA CC) still need adapters; only the interface plus the Ed25519 reference verifier exist.
  * Optional client-side encryption to the enclave key (pass-through ciphertext) is not implemented. The enclave key is published in the attestation report so a client can use it.
  * The scheduler has no DB connection, so it reports no heartbeat; its health shows indirectly through the jobs it enqueues.
  * Anonymous credits:
    * Timing and amount correlation between issuance and spending is not hidden. Fixed denominations help, but a user who issues and spends one token right away is linkable by timing.
    * Media jobs are not payable anonymously, because the result download needs an owner.
    * Sub-denomination dust is lost to fees (documented in the receipt).
  * The status page caches 15 s per API instance.
* Phase 9:
  * Response schemas cover the main payloads. A few admin responses are documented as plain `object`.
  * Contract tests validate request schemas and the spec's shape, not every response against its schema.
  * Wallet-age checks need an archive RPC (historical nonces). On a pruned node the binary search fails, and the rule then refuses (fails closed).
  * Each kill switch is checked with up to 5 s of cache, so a switch takes effect within about 5 s, not instantly.
  * There is no per-account RPM override, no estimator-margin endpoint, and no editing of economy parameters through the admin API.
  * `PUT /api/admin/models/:id` replaces all fields (no partial patch).
* Phase 10. **Not run in the authoring environment** (no Docker, Python, k6 or GitHub Actions there). Run them locally or in CI:
  * the Testcontainers suite (Redis/BullMQ/S3 conformance, real-Postgres concurrency);
  * Slither;
  * the k6 run;
  * both workflows;
  * `docker compose up`.

  What did run here: all 249 TS tests (PGlite + in-memory drivers + Anvil), the E2E flow, the in-process load test, and the Foundry gate (fmt / tests / snapshot / 100% coverage).
  * The load test ran with **170** concurrent streams here: Windows client editions cap the TCP accept backlog near 200, so a 500-connection burst is refused by the OS. CI raises `somaxconn` and runs 500.
  * The in-process load test uses PGlite (one connection), so it proves correctness under concurrency, not throughput. Throughput numbers come from k6 against Postgres.
  * Contracts are unaudited; Slither is not an audit.
* `docker compose up` has not been run in the authoring environment (no Docker there).
