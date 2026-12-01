# Velum production: status & checklist

## Sudah jalan di VPS (202.155.16.206)

| Bagian | Status |
|---|---|
| Release | `r20261201-221e197d8600` di `/opt/velum/current` (build ID dari hash source; tampil sebagai `git_sha` di `/api/status`) |
| Database | Postgres 16, database `velum`, user `velum` (password acak di `/etc/velum/db.env`) |
| Redis | 8.0, hanya localhost |
| Penyimpanan file | SeaweedFS (S3 API) di 127.0.0.1:8485, bucket `media` |
| Service | `velum@api` (8481), `velum@gateway` (8480), `velum@worker`, `velum@scheduler`: semuanya `NODE_ENV=production`, jalan sebagai user `velum` |
| Seed | profil **production**: **tidak ada** model mock, provider mock, chain lokal, atau akun demo |
| Rahasia | KMS master key & HMAC pepper dibuat acak di VPS (`/etc/velum/velum.env`), tidak pernah ditampilkan |
| Web | build production di `apps/web/dist` (tanpa dev wallet / faucet) |

**Belum publik:** runvelum.xyz masih menampilkan demo sampai `deploy/vps/03-switch.sh` dijalankan.

---

## Yang harus kamu isi sendiri

Edit `/etc/velum/operator.env` di VPS (`nano /etc/velum/operator.env`). Jangan tempel isinya di chat.

1. **`PROVIDER_KEYS`**: API key AI asli, contoh `PROVIDER_KEYS={"anthropic":["sk-ant-..."]}`.
   Setelah diisi, model Claude (Opus/Sonnet/Haiku 5.5) otomatis aktif saat seed dijalankan ulang.
2. **`ADMIN_BOOTSTRAP`**: alamat wallet kamu untuk masuk `/admin`, contoh `0xAbc...:owner`.
3. **`CHAINS`**: setelah kontrak di-deploy (lihat bawah), contoh:
   `CHAINS=[{"chainId":99901,"name":"Elysium","rpcUrls":["https://rpc.elysium.kinetiq.xyz"],"confirmations":20,"blockTimeMs":100}]`

Lalu jalankan ulang seed dan restart:
```bash
cd /opt/velum/current && set -a && . /etc/velum/velum.env && . /etc/velum/db.env && . /etc/velum/s3.env && . /etc/velum/operator.env && set +a && PATH=/opt/velum/node/bin:$PATH corepack pnpm@12.23.0 --filter @gw/seed run seed && systemctl restart velum@api velum@gateway velum@worker velum@scheduler
```

### Cek sebelum buka ke publik
- **Harga jual model.** Seed memakai harga jual = harga modal Anthropic (tanpa margin), dan harga Claude 5.5 di seed perlu dicocokkan dengan harga resmi terbaru. Atur di `/admin` → Models.
- **Free trial.** Di production tidak ada model trial (dulu mock). Kalau mau trial gratis di landing page, aktifkan di satu model murah lewat `/admin`; biayanya ditanggung platform (batas default: 20/hari per user, 5.000/hari total, maks 512 token output).

---

## Kontrak di Elysium (kamu yang menjalankan)

Elysium adalah Layer 2 milik Kinetiq untuk Hyperliquid (Arbitrum Orbit, settle ke HyperEVM chain 999), jaringan yang didukung GMGN. Data chain (dari sumber pihak ketiga, **cocokkan dengan dokumentasi resmi Kinetiq**): chain ID **99901** (testnet 99801), RPC `https://rpc.elysium.kinetiq.xyz`, explorer `https://elysium.kinetiq.xyz/explorer`, gas dalam **HYPE**, blok sekitar 100 ms. Jangan tertukar dengan "Elysium Chain" lama (chain ID 1339), jaringan lain yang tidak berhubungan.

Skrip: `deploy/elysium/deploy-contracts.sh`. Private key diketik ke prompt forge sendiri, tidak disimpan. Skrip menjalankan simulasi dulu dan baru broadcast setelah kamu ketik `YES`.

Yang dibutuhkan:

| Variabel | Isi |
|---|---|
| `SAFE` | Alamat multisig Safe kamu. Seluruh supply token, treasury, dan semua role admin jatuh ke sini. |
| `STABLE` | Alamat stablecoin (mis. USDC) di Elysium. Cek di explorer Elysium. |
| `DEX_ROUTER` | Router bergaya **Uniswap V2** (`swapExactTokensForTokens`). |
| `TWAP_ORACLE` | Kontrak dengan `consult(tokenIn, amountIn, tokenOut)`. |

> ⚠️ **Cek DEX dulu:** BuybackBurner Velum butuh router bergaya **Uniswap V2** dan oracle TWAP khusus. Kinetiq menyebut token di Elysium diperdagangkan lewat AMM long-tail lalu PropAMM; pastikan ada router bergaya V2 di Elysium, atau siapkan kontrak adapter (dan audit) sebelum buyback-burn dipakai. README project ini sendiri mencatat adapter TWAP production "masih harus dipilih per chain".
>
> ⚠️ **Kontrak belum diaudit** (dicatat di README project). Untuk token yang dijual ke publik, audit sangat disarankan.

Setelah deploy:
1. Kirim file `contracts/deployments/99901.json` ke VPS: `/opt/velum/current/contracts/deployments/`.
2. Isi `CHAINS`, jalankan ulang seed (perintah di atas).
3. Dari Safe: jalankan langkah konfigurasi yang di chain lokal dilakukan otomatis: `treasury.grantRole(BUYBACK_ROLE, keeper)`, `treasury.configureBuyback(...)`, `treasury.configureBurn(...)`, `router402.setAcceptedToken(STABLE, true)`.
4. Service on-chain (`indexer`, `sweeper`, `keeper`) butuh private key hot wallet (`SWEEPER_PRIVATE_KEY`, `GAS_FUNDER_PRIVATE_KEY`, `KEEPER_PRIVATE_KEY`) yang **kamu** isi di `/etc/velum/operator.env`, lalu `systemctl enable --now velum@indexer velum@sweeper velum@keeper` (beri tiap service file port metrics: `printf 'METRICS_PORT=9475\n' > /etc/velum/indexer.env`, 9476 sweeper, 9477 keeper).

---

## Pindah dari demo ke production

```bash
bash /opt/velum/current/deploy/vps/03-switch.sh
```
Mengganti blok `runvelum.xyz` di Caddy (backup otomatis) dan mematikan demo. Balik ke demo: pulihkan backup Caddyfile lalu `systemctl enable --now velum-stack velum-web`.

## Catatan temuan pemindai
- **Mock model / mock catalog / chain 31337**: hilang begitu switch dijalankan (production tidak punya data mock).
- **Build `local-dev`**: diganti build ID release. `image_digest` tetap kosong karena tidak memakai Docker; digest hanya ada kalau build image reproducible lewat Docker/CI (`.github/workflows/release.yml`).

---

## Model AI gratis (self-hosted)

- **Ollama** v0.40.19 di `127.0.0.1:11434` (service `ollama`, user `ollama`), CPU saja.
- Model: **Qwen2.5 1.5B Instruct** (`qwen2.5:1.5b`, lisensi Apache-2.0), konteks 4.096 token, output maks 1.024.
- Di Velum: provider `local`, model `qwen/qwen2.5-1.5b-instruct`, jadi **model free trial** di landing page. Harga untuk pemakaian berbayar $0,02 / $0,05 per 1 juta token (modal $0).
- Kunci: `PROVIDER_KEYS='{"local":["ollama-local"]}'` di `/etc/velum/operator.env` (placeholder; Ollama tidak memeriksa key). Kalau menambah Anthropic, gabungkan di JSON yang sama dan **tetap pakai tanda kutip tunggal**:
  `PROVIDER_KEYS='{"local":["ollama-local"],"anthropic":["sk-ant-..."]}'`
- Skrip pasang: `deploy/vps/04-local-llm.sh`.
- Batasan: 2 vCPU tanpa GPU, jadi satu permintaan dilayani sekaligus (~3 detik untuk jawaban pendek). Saat model sedang menjawab, CPU penuh dan situs lain di VPS bisa ikut melambat sebentar. Untuk banyak pengguna, pakai VPS dengan GPU atau provider API.
