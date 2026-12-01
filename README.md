<p align="center">
  <img src="apps/web/public/brand/velum-512.png" width="96" alt="Velum" />
</p>

<h1 align="center">Velum</h1>

<p align="center"><b>Ask any model. Leave no trace of you.</b></p>

<p align="center">
  A private, pay per use AI gateway with an OpenAI compatible API.<br />
  The model gets your prompt. Not your IP, your device or your account.
</p>

<p align="center">
  <a href="https://runvelum.xyz">Website</a> ·
  <a href="https://runvelum.xyz/docs/">Docs</a> ·
  <a href="https://runvelum.xyz/v1/models">Live models</a> ·
  <a href="https://runvelum.xyz/status">Status</a> ·
  <a href="https://x.com/runvelum">X</a>
</p>

---

## Why

Every call to an AI API carries more than the prompt: your IP address, your user agent, cookies and an account that links every request you have ever made. Velum sits in between. It rebuilds each request from an allow list of fields, sends it under a pooled platform key, and bills you per call from one balance.

## Try it

* **No setup:** open [runvelum.xyz](https://runvelum.xyz) and use the free trial. No wallet, no sign up.
* **With your existing code:** change only the base URL.

```python
from openai import OpenAI

client = OpenAI(base_url="https://runvelum.xyz/v1", api_key="YOUR_VELUM_KEY")
r = client.chat.completions.create(
    model="nvidia/nemotron-3.5-lightning-30b-a3b",
    messages=[{"role": "user", "content": "Hello"}],
)
print(r.choices[0].message.content)
```

```bash
curl https://runvelum.xyz/v1/models   # public, no key needed
```

## Features

**Privacy you can check**
* Requests are rebuilt from an allow list and sent under a pooled key: no client IP, user agent, cookies or account reach the provider.
* `POST /v1/outgoing` shows the exact upstream request before anything is sent. Nothing is charged.
* Prompts and completions are never stored. Call metadata is purged after 30 days, and the purge evidence is public.
* Anonymous credits: RFC 9474 blind signatures done in the browser, so paid calls can carry no account and no key.
* Sealed models: routed only to TEE hosts whose attestation is fresh and verified, and refused otherwise.

**Fair billing**
* The worst case cost is reserved first, then the actual usage is settled and the rest is released in the same step.
* A dropped stream bills only the tokens that reached you. A failed upstream bills nothing.
* Double entry ledger with append only journals, idempotency keys and a continuous invariant checker.
* Daily Merkle root of all billed calls, committed on chain, so anyone can verify a receipt.

**Built for developers**
* OpenAI wire format: chat (streaming, tools), embeddings, image jobs and the model list.
* API keys with spend caps, RPM/TPM limits, expiry, model and IP allow lists, and PII redaction.
* Multi provider routing with health scoring and retries: OpenAI compatible hosts, Anthropic, Google, self hosted models.
* Public status endpoint: running build, service health, success rate per model, retention evidence.

**Token economy (contracts in this repo)**
* Fixed supply token with no mint and no owner key, timelocked treasury owned by a Safe.
* Time weighted staking with lock tiers, hourly credit epochs, capped buyback and burn.
* 8 contracts, Foundry tested with unit, fuzz and invariant suites.

## Status

| | |
|---|---|
| Gateway, API, web app | ✅ Live at [runvelum.xyz](https://runvelum.xyz) |
| Models | ✅ Nemotron 3.5 Lightning, Mistral Large 4, Nemotron 3.5 Embed, Qwen2.5 1.5B (free trial). See [/v1/models](https://runvelum.xyz/v1/models) |
| Docs and public status | ✅ [/docs](https://runvelum.xyz/docs/) · [/status](https://runvelum.xyz/status) |
| Contracts on Robinhood Chain | 🔜 Not deployed yet. Wallet sign in, deposits, staking and on chain receipts go live with them |
| Contract audit | 🔜 Not audited yet |

## Architecture

```
            ┌──────────────┐
 client ───▶│   gateway    │──▶ providers (pooled keys, allow listed fields)
 (OpenAI    │  /v1/*       │
  SDK)      └──────┬───────┘
                   │ hold → settle (double entry ledger)
 browser ──▶ web ──┤
            ┌──────▼───────┐     ┌───────────┐     ┌──────────────┐
            │     api      │────▶│ Postgres  │◀────│ worker       │ media jobs, retention purge
            │  /api/*      │     │ Redis     │◀────│ scheduler    │
            └──────────────┘     │ S3        │◀────│ indexer      │ deposits, reorg safe
                                 └───────────┘     │ sweeper      │ forwarders → treasury
                                                   │ keeper       │ epochs, receipts, buyback
                                                   └──────┬───────┘
                                                          ▼
                                                     contracts
```

**Stack:** TypeScript on Node 24, Fastify, Drizzle ORM with PostgreSQL, Redis with BullMQ, S3 compatible storage, viem, React 19 with Vite, Solidity 0.8.28 with Foundry and OpenZeppelin. pnpm workspace with Turborepo.

## Repository layout

| Path | What |
|---|---|
| `apps/gateway` | OpenAI compatible `/v1` API |
| `apps/api` | Console, admin and public status API (`/api`) |
| `apps/web` | Website, console and admin (React) |
| `apps/worker`, `apps/scheduler` | Background jobs |
| `apps/indexer`, `apps/sweeper`, `apps/keeper` | On chain services |
| `packages/*` | Ledger, auth, providers, pricing, privacy, crypto, economy and more |
| `contracts` | Solidity contracts and Foundry tests |
| `deploy` | VPS setup scripts and the production checklist |

## Run locally

Requires Node 24, pnpm and [Foundry](https://getfoundry.sh) (for Anvil).

```bash
pnpm install
pnpm contracts:build
pnpm dev:stack     # API :8081, gateway :8080, local chain, embedded Postgres, mock provider
pnpm dev:web       # http://localhost:3000
```

Checks:

```bash
pnpm check         # architecture lint, typecheck, 230+ TypeScript tests
pnpm contracts:test
```

## Security

See [SECURITY.md](SECURITY.md) for the threat model. Please report vulnerabilities privately, never in a public issue.

## Engineering notes

The detailed design notes for every phase (ledger model, indexer, token economy, privacy, decisions and known gaps) are in [docs/ENGINEERING.md](docs/ENGINEERING.md).

## License

[MIT](LICENSE)
