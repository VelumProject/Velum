import { useEffect, useState, type ReactNode } from 'react';
import type { Address, Hex } from 'viem';
import { api, ApiError, BRAND, onLink, short, TICKER, usd, useApi, usePath, when } from '../lib.ts';
import { Copy, Modal, StatusBadge } from '../ui.tsx';
import { connectDev, connectInjected, devMint, hasInjectedWallet, loadDevStack, signIn, type DevStack, type Wallet } from '../wallet.ts';
import { AnonCredits, contractsOf, KeyEdit, positionAction, Receipts, StakeActions, type KeyFull } from './console-more.tsx';
import type { Status } from './landing.tsx';
import { Playground } from './playground.tsx';

interface Me {
  id: string;
  address: string;
  status: string;
  chain_id: number;
  balance: { available_usd: string; held_usd: string };
}

// The wallet object lives for the tab's lifetime (needed again for claims / dev mints).
let wallet: Wallet | undefined;
async function getWallet(dev: DevStack | undefined): Promise<Wallet> {
  if (wallet) return wallet;
  wallet = hasInjectedWallet() || !dev ? await connectInjected() : await connectDev(dev);
  return wallet;
}

const TABS: Array<[string, string] | string> = [
  'Use',
  ['', 'Overview'],
  ['playground', 'Playground'],
  ['keys', 'API keys'],
  ['usage', 'Usage'],
  ['activity', 'Activity'],
  ['receipts', 'Receipt proofs'],
  'Money',
  ['deposits', 'Deposits'],
  ['anon', 'Anonymous credits'],
  ['rewards', `Staking & rewards`],
  'Settings',
  ['webhooks', 'Webhooks'],
  ['sessions', 'Sessions'],
];

export function Console() {
  const me = useApi<Me>('/api/me');
  const [dev, setDev] = useState<DevStack>();
  useEffect(() => {
    void loadDevStack().then(setDev);
  }, []);
  const path = usePath();
  const tab = path.replace(/^\/console\/?/, '').split('/')[0] ?? '';

  if (me.loading && !me.data) return <div className="signin muted">Loading…</div>;
  if (me.error?.status === 401 || !me.data) return <SignIn dev={dev} onDone={me.reload} error={me.error && me.error.status !== 401 ? me.error.message : undefined} />;

  const page: Record<string, ReactNode> = {
    '': <Overview me={me.data} dev={dev} reloadMe={me.reload} />,
    playground: (
      <>
        <Head label="Try the gateway" title="Playground" />
        <Playground />
      </>
    ),
    anon: <AnonCredits reloadMe={me.reload} />,
    receipts: <Receipts dev={dev} />,
    keys: <Keys />,
    usage: <Usage />,
    activity: <Activity />,
    deposits: <Deposits dev={dev} reloadMe={me.reload} />,
    rewards: <Rewards dev={dev} reloadMe={me.reload} />,
    webhooks: <Webhooks />,
    sessions: <Sessions />,
  };
  return (
    <div className="wrap console">
      <aside className="side">
        {TABS.map((t) =>
          typeof t === 'string' ? (
            <span className="label" key={t}>
              {t}
            </span>
          ) : (
            <a key={t[0]} href={`/console${t[0] ? `/${t[0]}` : ''}`} onClick={onLink} className={tab === t[0] ? 'on' : ''}>
              {t[1]}
            </a>
          ),
        )}
        <span className="label">Account</span>
        <a href="#" onClick={(e) => (e.preventDefault(), void api('/api/auth/logout', { method: 'POST', body: {} }).then(() => ((wallet = undefined), me.reload())))}>
          Sign out
        </a>
        <span className="dim mono" style={{ padding: '6px 12px', fontSize: 11 }}>
          {short(me.data.address, 4)}
        </span>
      </aside>
      <main className="page">{page[tab] ?? <div className="empty">Unknown page</div>}</main>
    </div>
  );
}

// ---------------------------------------------------------------- sign in

function SignIn({ dev, onDone, error }: { dev: DevStack | undefined; onDone: () => void; error: string | undefined }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(error);
  const go = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      wallet = undefined;
      await signIn(await getWallet(dev));
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="signin">
      <div className="card">
        <span className="label">Console</span>
        <h1 className="h2">Sign in with your wallet.</h1>
        <p className="muted" style={{ margin: 0 }}>
          You sign one message to prove you own the address. Nothing is sent on chain, no funds move, and no email or password is needed. {BRAND} stores your address only encrypted.
        </p>
        {err && <div className="notice bad">{err}</div>}
        <button className="btn primary" onClick={go} disabled={busy}>
          {busy ? 'Waiting for signature…' : hasInjectedWallet() ? 'Connect wallet' : dev ? 'Use local dev wallet' : 'Connect wallet'}
        </button>
        {!hasInjectedWallet() && dev && <div className="notice">No browser wallet detected. Using a throwaway <b>dev wallet</b> on the local Anvil chain (development only).</div>}
        {!hasInjectedWallet() && !dev && <div className="notice">No browser wallet detected. Install any EIP-1193 wallet extension and reload.</div>}
        <a className="muted" href="/" onClick={onLink} style={{ fontSize: 14 }}>
          ← Back to the site
        </a>
      </div>
    </div>
  );
}

const Head = ({ title, label, right }: { title: string; label?: string; right?: ReactNode }) => (
  <div className="page-head">
    <div>
      {label && <div className="label">{label}</div>}
      <h1 className="h2" style={{ marginTop: label ? 10 : 0 }}>
        {title}
      </h1>
    </div>
    {right}
  </div>
);
const errText = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------- overview

function Overview({ me, dev, reloadMe }: { me: Me; dev: DevStack | undefined; reloadMe: () => void }) {
  const act = useApi<{ data: Array<{ id: string; type: string; amount_usd: string; at: string }> }>('/api/activity?limit=6');
  const keys = useApi<{ data: Array<{ revoked_at: string | null }> }>('/api/keys');
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  useEffect(() => {
    const t = setInterval(() => {
      reloadMe();
      act.reload();
    }, 5_000);
    return () => clearInterval(t);
  }, [reloadMe, act.reload]);
  const live = keys.data?.data.filter((k) => !k.revoked_at).length ?? 0;
  return (
    <>
      <Head label={`Account · ${short(me.address, 4)}`} title="Overview" right={me.status !== 'active' ? <StatusBadge s={me.status} /> : undefined} />
      <div className="kpis">
        <div className="card kpi">
          <span className="label">Available</span>
          <span className="big">{usd(me.balance.available_usd)}</span>
        </div>
        <div className="card kpi">
          <span className="label">Reserved by calls in flight</span>
          <span className="big">{usd(me.balance.held_usd)}</span>
        </div>
        <div className="card kpi">
          <span className="label">Active API keys</span>
          <span className="big">{live}</span>
          <a className="muted" href="/console/keys" onClick={onLink} style={{ fontSize: 14 }}>
            Manage keys →
          </a>
        </div>
      </div>
      {me.balance.available_usd === '0.000000' && (
        <div className="notice">
          Your balance is empty. <a href="/console/deposits" onClick={onLink} style={{ textDecoration: 'underline' }}>Deposit a stablecoin</a> to start.
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 14 }}>
        <div className="card" style={{ display: 'grid', gap: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="label">Recent activity</span>
            <a className="muted" href="/console/activity" onClick={onLink} style={{ fontSize: 13 }}>
              All →
            </a>
          </div>
          {act.data?.data.length ? (
            <table className="table">
              <tbody>
                {act.data.data.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <StatusBadge s={a.type} />
                    </td>
                    <td className="muted" style={{ fontSize: 13 }}>
                      {when(a.at)}
                    </td>
                    <td className={`r num ${a.amount_usd.startsWith('-') ? '' : 'ok'}`}>{usd(a.amount_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="empty">No activity yet.</div>
          )}
        </div>
        <div className="card" style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
          <span className="label">Promo code</span>
          <form
            className="row"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const r = await api<{ credited_usd: string }>('/api/promo/redeem', { method: 'POST', body: { code } });
                setMsg({ ok: true, text: `${usd(r.credited_usd)} credited.` });
                setCode('');
                reloadMe();
              } catch (err) {
                setMsg({ ok: false, text: errText(err) });
              }
            }}
          >
            <input className="input mono" placeholder="CODE" value={code} onChange={(e) => setCode(e.target.value)} style={{ flex: 1, minWidth: 120 }} />
            <button className="btn" disabled={!code}>
              Redeem
            </button>
          </form>
          {msg && <div className={`notice ${msg.ok ? 'ok' : 'bad'}`}>{msg.text}</div>}
          {dev && <span className="dim" style={{ fontSize: 12 }}>Local dev stack detected: you can mint test mUSD on the Deposits page.</span>}
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- keys

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  cap_usd: string | null;
  spent_usd: string;
  rpm_limit: number | null;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

function Keys() {
  const keys = useApi<{ data: KeyRow[] }>('/api/keys');
  const [form, setForm] = useState({ name: '', cap: '', rpm: '' });
  const [shown, setShown] = useState<{ key: string; name: string }>();
  const [edit, setEdit] = useState<KeyFull>();
  const [err, setErr] = useState<string>();
  const create = async () => {
    setErr(undefined);
    try {
      const r = await api<{ key: string; name: string }>('/api/keys', {
        method: 'POST',
        body: { name: form.name || 'default', ...(form.cap ? { cap_usd: form.cap } : {}), ...(form.rpm ? { rpm_limit: Number(form.rpm) } : {}) },
      });
      setShown(r);
      setForm({ name: '', cap: '', rpm: '' });
      keys.reload();
    } catch (e) {
      setErr(errText(e));
    }
  };
  const act = async (path: string, method: string, body?: unknown) => {
    try {
      const r = await api<{ key?: string; name?: string }>(path, { method, body: body ?? {} });
      if (r.key) setShown({ key: r.key, name: r.name ?? '' });
      keys.reload();
    } catch (e) {
      setErr(errText(e));
    }
  };
  return (
    <>
      <Head label="OpenAI-compatible" title="API keys" />
      <div className="card" style={{ display: 'grid', gap: 14 }}>
        <span className="label">New key</span>
        <div className="row">
          <input className="input" placeholder="Name (e.g. laptop)" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} style={{ flex: 2, minWidth: 160 }} />
          <input className="input mono" placeholder="Spend cap $ (optional)" value={form.cap} onChange={(e) => setForm({ ...form, cap: e.target.value })} style={{ flex: 1, minWidth: 140 }} />
          <input className="input mono" placeholder="Requests / min" value={form.rpm} onChange={(e) => setForm({ ...form, rpm: e.target.value.replace(/\D/g, '') })} style={{ flex: 1, minWidth: 120 }} />
          <button className="btn primary" onClick={create}>
            Create key
          </button>
        </div>
        {err && <div className="notice bad">{err}</div>}
      </div>
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Key</th>
              <th>Spent / cap</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {keys.data?.data.map((k) => (
              <tr key={k.id} style={{ opacity: k.revoked_at ? 0.45 : 1 }}>
                <td style={{ color: 'var(--white)' }}>{k.name}</td>
                <td className="mono" style={{ fontSize: 13 }}>
                  {k.prefix}…
                </td>
                <td className="num">
                  {usd(k.spent_usd)} / {k.cap_usd ? usd(k.cap_usd) : '∞'}
                </td>
                <td className="muted" style={{ fontSize: 13 }}>
                  {k.revoked_at ? 'revoked' : when(k.last_used_at)}
                </td>
                <td className="r">
                  {!k.revoked_at && (
                    <span className="row" style={{ justifyContent: 'flex-end' }}>
                      <button className="btn sm" onClick={() => setEdit(k as unknown as KeyFull)}>
                        Settings
                      </button>
                      <button className="btn sm" onClick={() => void act(`/api/keys/${k.id}/rotate`, 'POST', { grace_seconds: 3600 })}>
                        Rotate
                      </button>
                      <button className="btn sm danger" onClick={() => confirm(`Revoke "${k.name}"? Calls using it stop immediately.`) && void act(`/api/keys/${k.id}`, 'DELETE')}>
                        Revoke
                      </button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
            {keys.data && !keys.data.data.length && (
              <tr>
                <td colSpan={5} className="muted">
                  No keys yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="card" style={{ display: 'grid', gap: 10 }}>
        <span className="label">Quick start</span>
        <pre className="mono" style={{ margin: 0, fontSize: 12.5, whiteSpace: 'pre-wrap', color: 'var(--text)' }}>{`curl ${location.origin}/v1/chat/completions \\
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \\
  -d '{"model":"<model-id>","messages":[{"role":"user","content":"hello"}]}'`}</pre>
      </div>
      {edit && (
        <KeyEdit
          k={edit}
          onClose={(changed) => {
            setEdit(undefined);
            if (changed) keys.reload();
          }}
        />
      )}
      {shown && (
        <Modal title="Your new API key" onClose={() => setShown(undefined)}>
          <p className="muted" style={{ margin: 0 }}>
            Copy it now: it is shown <b style={{ color: 'var(--white)' }}>only once</b>. We keep a keyed hash, not the key itself.
          </p>
          <Copy value={shown.key} />
          <button className="btn primary" onClick={() => setShown(undefined)}>
            I stored it
          </button>
        </Modal>
      )}
    </>
  );
}

// ---------------------------------------------------------------- usage

function Usage() {
  const [group, setGroup] = useState<'day' | 'model' | 'key'>('day');
  const u = useApi<{ data: Array<Record<string, string | number | null>>; total_usd: string }>(`/api/usage?group_by=${group}`);
  return (
    <>
      <Head
        label="Last 30 days"
        title="Usage"
        right={
          <a className="btn sm" href={`/api/usage?group_by=${group}&format=csv`}>
            Download CSV
          </a>
        }
      />
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="segmented">
          {(['day', 'model', 'key'] as const).map((g) => (
            <button key={g} className={group === g ? 'on' : ''} onClick={() => setGroup(g)}>
              by {g}
            </button>
          ))}
        </div>
        <span className="num">Total {u.data ? usd(u.data.total_usd) : '—'}</span>
      </div>
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th>{group === 'key' ? 'Key' : group}</th>
              <th className="r">Calls</th>
              <th className="r">Input tokens</th>
              <th className="r">Output tokens</th>
              <th className="r">Cost</th>
            </tr>
          </thead>
          <tbody>
            {u.data?.data.map((r, i) => (
              <tr key={i}>
                <td className="mono" style={{ color: 'var(--white)', fontSize: 13 }}>
                  {String(r[group === 'key' ? 'key_id' : group] ?? '—').slice(0, 36)}
                </td>
                <td className="r num">{r.calls}</td>
                <td className="r num">{r.input_tokens}</td>
                <td className="r num">{r.output_tokens}</td>
                <td className="r num">{usd(String(r.cost_usd))}</td>
              </tr>
            ))}
            {u.data && !u.data.data.length && (
              <tr>
                <td colSpan={5} className="muted">
                  No calls in this period.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- activity (cursor pagination)

function Activity() {
  const [items, setItems] = useState<Array<{ id: string; type: string; amount_usd: string; at: string; details: Record<string, unknown> }>>([]);
  const [next, setNext] = useState<string | null | undefined>(undefined);
  const load = async (before?: string) => {
    const r = await api<{ data: typeof items; next_before: string | null }>(`/api/activity?limit=25${before ? `&before=${before}` : ''}`);
    setItems((x) => (before ? [...x, ...r.data] : r.data));
    setNext(r.next_before);
  };
  useEffect(() => {
    void load();
  }, []);
  return (
    <>
      <Head label="Balance changes" title="Activity" />
      <div className="card" style={{ padding: 0 }}>
        <table className="table">
          <thead>
            <tr>
              <th>Type</th>
              <th>When</th>
              <th>Details</th>
              <th className="r">Amount</th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => (
              <tr key={a.id}>
                <td>
                  <StatusBadge s={a.type} />
                </td>
                <td className="muted" style={{ fontSize: 13 }}>
                  {when(a.at)}
                </td>
                <td className="mono dim" style={{ fontSize: 12 }}>
                  {Object.entries(a.details)
                    .map(([k, v]) => `${k}=${String(v).slice(0, 18)}`)
                    .join(' ')}
                </td>
                <td className={`r num ${a.amount_usd.startsWith('-') ? '' : 'ok'}`}>{usd(a.amount_usd)}</td>
              </tr>
            ))}
            {next !== undefined && !items.length && (
              <tr>
                <td colSpan={4} className="muted">
                  Nothing yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {next && (
        <button className="btn" onClick={() => void load(next)} style={{ justifySelf: 'center' }}>
          Load more
        </button>
      )}
    </>
  );
}

// ---------------------------------------------------------------- deposits

function Deposits({ dev, reloadMe }: { dev: DevStack | undefined; reloadMe: () => void }) {
  const addrs = useApi<{ data: Array<{ chain_id: number; address: string; accepted_tokens: Array<{ symbol: string }> }> }>('/api/deposits/addresses');
  const hist = useApi<{ data: Array<{ ref: string; chain_id: number; token: string; usd: string | null; status: string; created_at: string; tx_hash: string }> }>('/api/deposits');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string>();
  useEffect(() => {
    const t = setInterval(() => {
      hist.reload();
      reloadMe();
    }, 3_000);
    return () => clearInterval(t);
  }, [hist.reload, reloadMe]);
  return (
    <>
      <Head label="Stablecoins" title="Deposits" />
      <p className="muted" style={{ margin: 0, maxWidth: 680 }}>
        Each chain gives you a personal deposit address (a contract only able to forward funds to the treasury). Send an accepted token to it; it is credited after the chain's confirmations. Large or unusual deposits are reviewed by hand.
      </p>
      {addrs.data?.data.map((a) => (
        <div className="card" key={a.chain_id} style={{ display: 'grid', gap: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="label">Chain {a.chain_id}</span>
            <span className="row">
              {a.accepted_tokens.map((t) => (
                <span className="badge" key={t.symbol}>
                  {t.symbol}
                </span>
              ))}
            </span>
          </div>
          <Copy value={a.address} label="ADDRESS" />
          {dev && a.chain_id === dev.chainId && (
            <div className="row">
              <button
                className="btn sm"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setMsg(undefined);
                  try {
                    const w = await getWallet(dev);
                    await devMint(dev, w, a.address as Address, 25);
                    setMsg('Sent 25 test mUSD. It is credited after 2 confirmations (a few seconds).');
                  } catch (e) {
                    setMsg(errText(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                DEV · mint 25 test mUSD here
              </button>
              {msg && <span className="muted" style={{ fontSize: 13 }}>{msg}</span>}
            </div>
          )}
        </div>
      ))}
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th>When</th>
              <th>Chain</th>
              <th>Token</th>
              <th>Tx</th>
              <th>Status</th>
              <th className="r">Credited</th>
            </tr>
          </thead>
          <tbody>
            {hist.data?.data.map((d) => (
              <tr key={d.ref}>
                <td className="muted" style={{ fontSize: 13 }}>
                  {when(d.created_at)}
                </td>
                <td className="num">{d.chain_id}</td>
                <td>{d.token}</td>
                <td className="mono dim" style={{ fontSize: 12 }}>
                  {short(d.tx_hash, 6)}
                </td>
                <td>
                  <StatusBadge s={d.status} />
                </td>
                <td className="r num">{d.usd ? usd(d.usd) : '—'}</td>
              </tr>
            ))}
            {hist.data && !hist.data.data.length && (
              <tr>
                <td colSpan={6} className="muted">
                  No deposits yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- staking & rewards

function Rewards({ dev, reloadMe }: { dev: DevStack | undefined; reloadMe: () => void }) {
  const st = useApi<{ positions: Array<{ chain_id: number; position_id: string; amount_raw: string; tier: number; state: string }>; share_of_active_weight_bps: number; projected_hourly_credit_usd: string }>('/api/staking');
  const rw = useApi<{ data: Array<{ epoch: string; amount_usd: string; claimed: boolean; epoch_status: string; auto_claim_submitted: boolean }> }>('/api/rewards');
  const status = useApi<Status>('/api/status');
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const claim = async (epoch: string) => {
    setMsg(undefined);
    try {
      const c = await api<{ contract: Address; calldata: Hex; chain_id: number }>(`/api/rewards/${epoch}/claim`);
      const w = await getWallet(dev);
      if (w.chainId !== c.chain_id) throw new Error(`Switch your wallet to chain ${c.chain_id} to claim.`);
      const tx = await w.sendTransaction({ to: c.contract, data: c.calldata });
      setMsg({ ok: true, text: `Claim sent (${short(tx, 6)}). Credit arrives after confirmations.` });
      setTimeout(() => (rw.reload(), reloadMe()), 6_000);
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    }
  };
  const tiers = ['flexible', '30 days', '90 days', '180 days'];
  return (
    <>
      <Head label={TICKER} title="Staking & rewards" />
      <div className="kpis">
        <div className="card kpi">
          <span className="label">Your share of active weight</span>
          <span className="big">{st.data ? `${(st.data.share_of_active_weight_bps / 100).toFixed(2)}%` : '—'}</span>
        </div>
        <div className="card kpi">
          <span className="label">Projected credit / hour</span>
          <span className="big">{st.data ? usd(st.data.projected_hourly_credit_usd) : '—'}</span>
          <span className="muted" style={{ fontSize: 13 }}>
            Estimate from recent pools; thresholds apply.
          </span>
        </div>
        <div className="card kpi">
          <span className="label">Positions</span>
          <span className="big">{st.data?.positions.length ?? '—'}</span>
          <span className="muted" style={{ fontSize: 13 }}>
            Stake from your wallet on the staking contract.
          </span>
        </div>
      </div>
      <StakeActions getWallet={() => getWallet(dev)} dev={dev} onDone={() => (st.reload(), rw.reload())} />
      {!!st.data?.positions.length && (
        <div className="card" style={{ padding: 0 }}>
          <table className="table">
            <thead>
              <tr>
                <th>Position</th>
                <th>Lock</th>
                <th>State</th>
                <th className="r">Amount ({TICKER})</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {st.data.positions.map((p) => (
                <tr key={`${p.chain_id}-${p.position_id}`}>
                  <td className="num">#{p.position_id}</td>
                  <td>{tiers[p.tier] ?? p.tier}</td>
                  <td>
                    <StatusBadge s={p.state} />
                  </td>
                  <td className="r num">{(Number(BigInt(p.amount_raw) / 10n ** 14n) / 1e4).toLocaleString()}</td>
                  <td className="r">
                    {(p.state === 'active' || p.state === 'cooldown') && (
                      <button
                        className="btn sm"
                        onClick={async () => {
                          setMsg(undefined);
                          try {
                            const w = await getWallet(dev);
                            const vault = contractsOf(status.data, p.chain_id)?.stakingVault;
                            if (!vault) throw new Error('No staking contract for this chain.');
                            await positionAction(w, vault, p.position_id, p.state === 'active' ? 'requestUnstake' : 'withdraw');
                            setMsg({ ok: true, text: p.state === 'active' ? 'Unstake requested: the cooldown has started.' : 'Withdrawal sent.' });
                            setTimeout(st.reload, 5_000);
                          } catch (e) {
                            setMsg({ ok: false, text: errText(e) });
                          }
                        }}
                      >
                        {p.state === 'active' ? 'Unstake' : 'Withdraw'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {msg && <div className={`notice ${msg.ok ? 'ok' : 'bad'}`}>{msg.text}</div>}
      <div className="card" style={{ padding: 0 }}>
        <table className="table">
          <thead>
            <tr>
              <th>Epoch (hour)</th>
              <th>Status</th>
              <th className="r">Credit</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rw.data?.data.map((r) => (
              <tr key={r.epoch}>
                <td className="num">{r.epoch}</td>
                <td>{r.claimed ? <StatusBadge s="credited" /> : r.auto_claim_submitted ? <span className="badge">auto-claim sent</span> : <StatusBadge s={r.epoch_status} />}</td>
                <td className="r num">{usd(r.amount_usd)}</td>
                <td className="r">
                  {!r.claimed && r.epoch_status === 'posted' && !r.auto_claim_submitted && (
                    <button className="btn sm" onClick={() => void claim(r.epoch)}>
                      Claim
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {rw.data && !rw.data.data.length && (
              <tr>
                <td colSpan={4} className="muted">
                  No rewards yet. Rewards are computed every hour from time-weighted stake.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- webhooks

function Webhooks() {
  const wh = useApi<{ data: Array<{ id: string; url: string; events: string[]; enabled: boolean; disabled_reason: string | null }>; signature_header: string }>('/api/webhooks');
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<string[]>(['job.completed', 'deposit.credited']);
  const [secret, setSecret] = useState<string>();
  const [err, setErr] = useState<string>();
  const all = ['job.completed', 'job.failed', 'deposit.credited'];
  const call = async (p: Promise<unknown>) => {
    setErr(undefined);
    try {
      await p;
      wh.reload();
    } catch (e) {
      setErr(errText(e));
    }
  };
  return (
    <>
      <Head label="Signed with HMAC-SHA256" title="Webhooks" />
      {wh.error?.status === 501 ? (
        <div className="empty">Webhooks are not enabled on this deployment.</div>
      ) : (
        <>
          <div className="card" style={{ display: 'grid', gap: 12 }}>
            <span className="label">New endpoint</span>
            <div className="row">
              <input className="input" placeholder="https://example.com/hooks" value={url} onChange={(e) => setUrl(e.target.value)} style={{ flex: 1, minWidth: 240 }} />
              <button
                className="btn primary"
                disabled={!url || !events.length}
                onClick={() =>
                  void call(
                    api<{ secret: string }>('/api/webhooks', { method: 'POST', body: { url, events } }).then((r) => {
                      setSecret(r.secret);
                      setUrl('');
                    }),
                  )
                }
              >
                Add
              </button>
            </div>
            <div className="row">
              {all.map((e) => (
                <label key={e} className="row mono" style={{ fontSize: 12, gap: 6 }}>
                  <input type="checkbox" checked={events.includes(e)} onChange={() => setEvents((x) => (x.includes(e) ? x.filter((y) => y !== e) : [...x, e]))} /> {e}
                </label>
              ))}
            </div>
            {err && <div className="notice bad">{err}</div>}
          </div>
          <div className="card" style={{ padding: 0 }}>
            <table className="table">
              <tbody>
                {wh.data?.data.map((w) => (
                  <tr key={w.id}>
                    <td className="mono" style={{ fontSize: 13, color: 'var(--white)' }}>
                      {w.url}
                    </td>
                    <td className="mono dim" style={{ fontSize: 12 }}>
                      {w.events.join(', ')}
                    </td>
                    <td>{w.enabled ? <StatusBadge s="active" /> : <span className="badge bad">{w.disabled_reason ?? 'disabled'}</span>}</td>
                    <td className="r">
                      <span className="row" style={{ justifyContent: 'flex-end' }}>
                        <button className="btn sm" onClick={() => void call(api(`/api/webhooks/${w.id}`, { method: 'PATCH', body: { enabled: !w.enabled } }))}>
                          {w.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button className="btn sm" disabled={!w.enabled} onClick={() => void call(api(`/api/webhooks/${w.id}/test`, { method: 'POST', body: {} }))}>
                          Send test
                        </button>
                        <button className="btn sm danger" onClick={() => void call(api(`/api/webhooks/${w.id}`, { method: 'DELETE', body: {} }))}>
                          Delete
                        </button>
                      </span>
                    </td>
                  </tr>
                ))}
                {wh.data && !wh.data.data.length && (
                  <tr>
                    <td className="muted">No endpoints.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
      {secret && (
        <Modal title="Signing secret" onClose={() => setSecret(undefined)}>
          <p className="muted" style={{ margin: 0 }}>
            Shown once. Verify every delivery: HMAC-SHA256(secret, "&lt;t&gt;.&lt;raw body&gt;") must match <span className="mono">v1</span> in the <span className="mono">{wh.data?.signature_header}</span> header.
          </p>
          <Copy value={secret} />
          <button className="btn primary" onClick={() => setSecret(undefined)}>
            Done
          </button>
        </Modal>
      )}
    </>
  );
}

// ---------------------------------------------------------------- sessions

function Sessions() {
  const s = useApi<{ data: Array<{ id: string; device: string; chain_id: number; created_at: string; last_seen_at: string; current: boolean; same_network: boolean }> }>('/api/sessions');
  return (
    <>
      <Head
        label="Signed-in devices"
        title="Sessions"
        right={
          <button className="btn sm danger" onClick={() => void api('/api/sessions/revoke-all', { method: 'POST', body: {} }).then(s.reload)}>
            Sign out other devices
          </button>
        }
      />
      <div className="card" style={{ padding: 0 }}>
        <table className="table">
          <thead>
            <tr>
              <th>Device</th>
              <th>Signed in</th>
              <th>Last seen</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {s.data?.data.map((x) => (
              <tr key={x.id}>
                <td style={{ color: 'var(--white)' }}>
                  {x.device} {x.current && <span className="badge ok">this device</span>}
                </td>
                <td className="muted" style={{ fontSize: 13 }}>
                  {when(x.created_at)}
                </td>
                <td className="muted" style={{ fontSize: 13 }}>
                  {when(x.last_seen_at)}
                </td>
                <td className="r">
                  {!x.current && (
                    <button className="btn sm danger" onClick={() => void api(`/api/sessions/${x.id}`, { method: 'DELETE', body: {} }).then(s.reload)}>
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="dim" style={{ fontSize: 13, margin: 0 }}>
        We store a coarse device label and keyed hashes only — never your IP address or full user agent.
      </p>
    </>
  );
}

