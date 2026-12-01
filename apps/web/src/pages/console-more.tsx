import { useEffect, useState } from 'react';
import { createPublicClient, custom, encodeFunctionData, erc20Abi, http, parseAbi, parseUnits, type Address, type Hex } from 'viem';
import { b64u, blindNew, finalize, importIssuer, loadTokens, saveTokens, unb64u, type IssuerKey } from '../blind.ts';
import { api, ApiError, TICKER, usd, useApi } from '../lib.ts';
import { Copy, Modal } from '../ui.tsx';
import type { DevStack, Wallet } from '../wallet.ts';
import type { Status } from './landing.tsx';

const errText = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));
const contractsOf = (s: Status | undefined, chainId?: number) => s?.contracts.find((c) => chainId === undefined || c.chain_id === chainId)?.addresses as Record<string, Address> | undefined;

// ---------------------------------------------------------------- anonymous credits

export function AnonCredits({ reloadMe }: { reloadMe: () => void }) {
  const [issuer, setIssuer] = useState<IssuerKey>();
  const [n, setN] = useState(10);
  const [tokens, setTokens] = useState(loadTokens());
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void fetch('/v1/anon/keys')
      .then((r) => (r.ok ? r.json() : undefined))
      .then(async (j?: { data: Array<{ id: string; denomination_usd: string; public_key_spki_b64: string }> }) => {
        const k = j?.data[0];
        if (k) setIssuer(await importIssuer(k.id, k.denomination_usd, k.public_key_spki_b64));
      });
  }, []);
  const value = tokens.reduce((s, t) => s + Math.round(Number(t.usd) * 1e6), 0); // lint-allow-number (display of a token count x fixed denomination)
  const issue = async () => {
    if (!issuer) return;
    setBusy(true);
    setMsg(undefined);
    try {
      const pending = await Promise.all(Array.from({ length: n }, () => blindNew(issuer)));
      const r = await api<{ signatures: string[]; charged_usd: string }>('/api/anon/issue', { method: 'POST', body: { key_id: issuer.id, blinded: pending.map((p) => b64u(p.blinded)) } });
      const fresh = await Promise.all(r.signatures.map((s, i) => finalize(issuer, pending[i]!, unb64u(s))));
      const all = [...loadTokens(), ...fresh.map((token) => ({ keyId: issuer.id, usd: issuer.denominationUsd, token }))];
      saveTokens(all);
      setTokens(all);
      setMsg({ ok: true, text: `${fresh.length} tokens created in this browser; ${usd(r.charged_usd)} moved from your balance.` });
      reloadMe();
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="page-head">
        <div>
          <div className="label">RFC 9474 blind signatures</div>
          <h1 className="h2" style={{ marginTop: 10 }}>
            Anonymous credits
          </h1>
        </div>
      </div>
      <p className="muted" style={{ margin: 0, maxWidth: 720 }}>
        Turn part of your balance into bearer tokens. Your browser blinds each token before asking for a signature, so we sign it without ever seeing it. When you later spend a token on the API, nothing links that call to this account. Each token is worth one fixed amount; change from a call comes back as new tokens.
      </p>
      <div className="kpis">
        <div className="card kpi">
          <span className="label">Tokens in this browser</span>
          <span className="big">{tokens.length}</span>
        </div>
        <div className="card kpi">
          <span className="label">Value</span>
          <span className="big">{usd(`${Math.floor(value / 1e6)}.${String(value % 1e6).padStart(6, '0')}`)}</span>
        </div>
        <div className="card kpi">
          <span className="label">Denomination</span>
          <span className="big">{issuer ? usd(issuer.denominationUsd) : '—'}</span>
          <span className="dim mono" style={{ fontSize: 11 }}>{issuer ? `issuer key ${issuer.id}` : 'no issuer key published'}</span>
        </div>
      </div>
      <div className="card" style={{ display: 'grid', gap: 12 }}>
        <span className="label">Create tokens</span>
        <div className="row">
          <input className="input mono" type="number" min={1} max={200} value={n} onChange={(e) => setN(Math.max(1, Math.min(200, Number(e.target.value) || 1)))} style={{ width: 120 }} />
          <span className="muted">tokens · {issuer ? usd(`${(Number(issuer.denominationUsd) * n).toFixed(6)}`) : '—'}</span>
          <button className="btn primary" disabled={!issuer || busy} onClick={() => void issue()}>
            {busy ? 'Blinding & signing…' : 'Create'}
          </button>
        </div>
        {msg && <div className={`notice ${msg.ok ? 'ok' : 'bad'}`}>{msg.text}</div>}
        <div className="notice">
          Tokens are bearer value stored only in this browser (local storage). Clearing site data loses them; back them up below. Spend them in the Playground, or with <span className="mono">X-Anon-Tokens</span> on <span className="mono">/v1/chat/completions</span>.
        </div>
      </div>
      {!!tokens.length && (
        <div className="card" style={{ display: 'grid', gap: 12 }}>
          <span className="label">Backup</span>
          <Copy value={tokens.map((t) => t.token).join(',')} label="TOKENS" />
          <div className="row">
            <button
              className="btn sm danger"
              onClick={() => {
                if (!confirm('Delete every token stored in this browser? Their value is lost unless you saved the backup.')) return;
                saveTokens([]);
                setTokens([]);
              }}
            >
              Forget all tokens
            </button>
          </div>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- receipt proofs

interface Proof {
  call_id: string;
  epoch: string;
  status: string;
  chain_id: number;
  contract: Address;
  root: Hex;
  tx_hash: string | null;
  receipt: { call_id: Hex; account_hmac: Hex; model: string; cost_micro_usd: string; ts: string };
  proof: Hex[];
}
const BILLING_ABI = parseAbi(['function verifyReceipt(uint256 epoch, bytes16 callId, bytes32 accountHmac, string model, uint256 costMicroUsd, uint64 ts, bytes32[] proof) view returns (bool)']);

export function Receipts({ dev }: { dev: DevStack | undefined }) {
  const [call, setCall] = useState(new URLSearchParams(location.search).get('call') ?? '');
  const [p, setP] = useState<Proof>();
  const [err, setErr] = useState<string>();
  const [verified, setVerified] = useState<boolean>();
  const look = async (id = call) => {
    setErr(undefined);
    setP(undefined);
    setVerified(undefined);
    try {
      setP(await api<Proof>(`/api/receipts/${encodeURIComponent(id.trim())}/proof`));
    } catch (e) {
      setErr(errText(e));
    }
  };
  useEffect(() => {
    if (call) void look(call);
  }, []);
  const verify = async () => {
    if (!p) return;
    try {
      const eth = (window as unknown as { ethereum?: { request(a: unknown): Promise<unknown> } }).ethereum;
      const client = createPublicClient({ transport: eth ? custom(eth) : http(dev?.rpcUrl) });
      const ok = await client.readContract({ address: p.contract, abi: BILLING_ABI, functionName: 'verifyReceipt', args: [BigInt(p.epoch), p.receipt.call_id, p.receipt.account_hmac, p.receipt.model, BigInt(p.receipt.cost_micro_usd), BigInt(p.receipt.ts), p.proof] });
      setVerified(ok);
    } catch (e) {
      setErr(`On-chain check failed: ${errText(e)}`);
    }
  };
  return (
    <>
      <div className="page-head">
        <div>
          <div className="label">Daily on-chain commitment</div>
          <h1 className="h2" style={{ marginTop: 10 }}>
            Receipt proofs
          </h1>
        </div>
      </div>
      <p className="muted" style={{ margin: 0, maxWidth: 720 }}>
        Every settled call is a leaf in a Merkle tree whose root is committed on chain once a day. Paste a call id (from a receipt or the activity list) to get its inclusion proof, then check it against the contract yourself — no need to trust this page.
      </p>
      <div className="card row">
        <input className="input mono" placeholder="call id (uuid)" value={call} onChange={(e) => setCall(e.target.value)} style={{ flex: 1, minWidth: 260 }} />
        <button className="btn primary" disabled={!call} onClick={() => void look()}>
          Get proof
        </button>
      </div>
      {err && <div className="notice bad">{err.includes('No committed') ? 'Not committed yet: receipts are committed once the UTC day closes.' : err}</div>}
      {p && (
        <div className="card" style={{ display: 'grid', gap: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="label">
              Day {p.epoch} · {p.status}
            </span>
            {p.status === 'committed' && (
              <button className="btn sm" onClick={() => void verify()}>
                Verify on chain
              </button>
            )}
          </div>
          {verified !== undefined && <div className={`notice ${verified ? 'ok' : 'bad'}`}>{verified ? 'The contract confirms this receipt is part of the committed root.' : 'The contract REJECTED this proof.'}</div>}
          <Copy label="ROOT" value={p.root} />
          <Copy label="CONTRACT" value={p.contract} />
          <pre className="mono" style={{ margin: 0, padding: 14, borderRadius: 10, background: 'var(--bg-2)', border: '1px solid var(--line)', fontSize: 12, overflow: 'auto' }}>
            {JSON.stringify({ receipt: p.receipt, proof: p.proof }, null, 2)}
          </pre>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- staking actions (from the wallet)

const VAULT_ABI = parseAbi(['function stake(uint256 amount, uint8 tier) returns (uint256)', 'function requestUnstake(uint256 id)', 'function withdraw(uint256 id)']);
const TIERS = [
  ['Flexible', '×1.00'],
  ['30 days', '×1.25'],
  ['90 days', '×1.50'],
  ['180 days', '×2.00'],
];

export function StakeActions({ getWallet, dev, onDone }: { getWallet: () => Promise<Wallet>; dev: DevStack | undefined; onDone: () => void }) {
  const status = useApi<Status>('/api/status');
  const [amount, setAmount] = useState('100');
  const [tier, setTier] = useState(0);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const step = async (label: string, fn: (w: Wallet, c: Record<string, Address>) => Promise<void>) => {
    setBusy(true);
    setMsg({ ok: true, text: `${label}…` });
    try {
      const w = await getWallet();
      const c = contractsOf(status.data, w.chainId);
      if (!c?.stakingVault || !c.token) throw new Error(`No staking contract on chain ${w.chainId}.`);
      await fn(w, c);
      setMsg({ ok: true, text: `${label}: sent. Positions update after confirmations.` });
      setTimeout(onDone, 5_000);
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card" style={{ display: 'grid', gap: 14 }}>
      <span className="label">Stake {TICKER}</span>
      <div className="grid4" style={{ gap: 8 }}>
        {TIERS.map(([k, v], i) => (
          <button key={k} className="card" onClick={() => setTier(i)} style={{ textAlign: 'left', cursor: 'pointer', padding: 14, borderColor: tier === i ? 'rgba(255,255,255,.45)' : undefined }}>
            <span className="label">{k}</span>
            <div style={{ font: '400 26px var(--head)', color: 'var(--white)', marginTop: 8 }}>{v}</div>
          </button>
        ))}
      </div>
      <div className="row">
        <input className="input mono" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} style={{ width: 160 }} />
        <span className="muted">{TICKER}</span>
        <button
          className="btn primary"
          disabled={busy || !amount}
          onClick={() =>
            void step('Approve + stake', async (w, c) => {
              const raw = parseUnits(amount, 18);
              await w.sendTransaction({ to: c.token!, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [c.stakingVault!, raw] }) });
              await w.sendTransaction({ to: c.stakingVault!, data: encodeFunctionData({ abi: VAULT_ABI, functionName: 'stake', args: [raw, tier] }) });
            })
          }
        >
          Stake
        </button>
        {dev?.faucetKey && (
          <button
            className="btn sm"
            disabled={busy}
            onClick={() =>
              void step(`DEV faucet: 1,000 ${TICKER}`, async (w, c) => {
                const { privateKeyToAccount } = await import('viem/accounts');
                const { createWalletClient } = await import('viem');
                const faucet = createWalletClient({ account: privateKeyToAccount(dev.faucetKey!), transport: http(dev.rpcUrl), chain: { id: dev.chainId, name: 'Local', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [dev.rpcUrl] } } } });
                await faucet.sendTransaction({ to: c.token!, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [w.address, parseUnits('1000', 18)] }) });
              })
            }
          >
            DEV · get 1,000 test {TICKER}
          </button>
        )}
      </div>
      <span className="dim" style={{ fontSize: 13 }}>
        Locked positions can request unstake after the lock; withdrawal opens after the cooldown. Weight starts counting from the block you stake in.
      </span>
      {msg && <div className={`notice ${msg.ok ? '' : 'bad'}`}>{msg.text}</div>}
    </div>
  );
}

export async function positionAction(w: Wallet, vault: Address, id: string, action: 'requestUnstake' | 'withdraw') {
  return w.sendTransaction({ to: vault, data: encodeFunctionData({ abi: VAULT_ABI, functionName: action, args: [BigInt(id)] }) });
}
export { contractsOf };

// ---------------------------------------------------------------- key settings

export interface KeyFull {
  id: string;
  name: string;
  cap_usd: string | null;
  rpm_limit: number | null;
  tpm_limit: number | null;
  expires_at: string | null;
  allowed_models: string[] | null;
  allowed_ips_cidr: string[] | null;
  pii_redaction: boolean;
}

export function KeyEdit({ k, onClose }: { k: KeyFull; onClose: (changed: boolean) => void }) {
  const [f, setF] = useState({
    name: k.name,
    cap: k.cap_usd ? String(Number(k.cap_usd)) : '',
    rpm: k.rpm_limit?.toString() ?? '',
    tpm: k.tpm_limit?.toString() ?? '',
    expires: k.expires_at ? k.expires_at.slice(0, 10) : '',
    models: (k.allowed_models ?? []).join(', '),
    ips: (k.allowed_ips_cidr ?? []).join(', '),
    pii: k.pii_redaction,
  });
  const [err, setErr] = useState<string>();
  const list = (s: string) => (s.trim() ? s.split(',').map((x) => x.trim()).filter(Boolean) : null);
  const save = async () => {
    try {
      await api(`/api/keys/${k.id}`, {
        method: 'PATCH',
        body: {
          name: f.name,
          cap_usd: f.cap ? f.cap : null,
          rpm_limit: f.rpm ? Number(f.rpm) : null,
          tpm_limit: f.tpm ? Number(f.tpm) : null,
          expires_at: f.expires ? new Date(`${f.expires}T23:59:59Z`).toISOString() : null,
          allowed_models: list(f.models),
          allowed_ips_cidr: list(f.ips),
          pii_redaction: f.pii,
        },
      });
      onClose(true);
    } catch (e) {
      setErr(errText(e));
    }
  };
  const field = (label: string, key: keyof typeof f, ph = '') => (
    <label className="field">
      <span className="label">{label}</span>
      <input className="input mono" value={String(f[key])} placeholder={ph} onChange={(e) => setF({ ...f, [key]: e.target.value })} />
    </label>
  );
  return (
    <Modal title={`Key settings · ${k.name}`} onClose={() => onClose(false)}>
      {field('Name', 'name')}
      <div className="row" style={{ alignItems: 'stretch' }}>
        <div style={{ flex: 1 }}>{field('Spend cap $', 'cap', 'no cap')}</div>
        <div style={{ flex: 1 }}>{field('Requests / min', 'rpm', 'account default')}</div>
        <div style={{ flex: 1 }}>{field('Tokens / min', 'tpm', 'no limit')}</div>
      </div>
      <label className="field">
        <span className="label">Expires</span>
        <input className="input mono" type="date" value={f.expires} onChange={(e) => setF({ ...f, expires: e.target.value })} />
      </label>
      {field('Allowed models (comma-separated, * wildcards)', 'models', 'all models')}
      {field('Allowed IP ranges (CIDR)', 'ips', 'any address')}
      <label className="row" style={{ gap: 10 }}>
        <input type="checkbox" checked={f.pii} onChange={(e) => setF({ ...f, pii: e.target.checked })} />
        <span>Redact personal data (emails, phone numbers, cards…) from prompts before they leave</span>
      </label>
      {err && <div className="notice bad">{err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn" onClick={() => onClose(false)}>
          Cancel
        </button>
        <button className="btn primary" onClick={() => void save()}>
          Save
        </button>
      </div>
    </Modal>
  );
}

