import { useEffect, useState, type ReactNode } from 'react';
import { api, BRAND, onLink, short, usd, useApi, usePath, when } from '../lib.ts';
import { Copy, Modal } from '../ui.tsx';
import { connectDevKey, connectInjected, hasInjectedWallet, loadDevStack, signIn, type DevStack } from '../wallet.ts';

// Admin console. Every call goes to /api/admin/* with the admin session cookie; the server re-checks the role on each request.
type Role = 'owner' | 'operator' | 'viewer';
interface AdminMe {
  admin_id: string;
  role: Role;
}
const RANK: Record<Role, number> = { viewer: 0, operator: 1, owner: 2 };
const can = (me: AdminMe, min: Role) => RANK[me.role] >= RANK[min];
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// The admin UI is reduced to the one thing the owner manages here: the token CA shown on the site.
// The other admin pages (and their APIs) still exist in the code base; they are just not linked.
const TABS: Array<[string, string, Role]> = [['', 'Token / CA', 'viewer']];

export function Admin() {
  const me = useApi<AdminMe>('/api/admin/me');
  const path = usePath();
  const tab = path.replace(/^\/admin\/?/, '').split('/')[0] ?? '';
  if (me.loading && !me.data) return <div className="signin muted">Loading…</div>;
  if (!me.data) return <AdminSignIn onDone={me.reload} />;
  const m = me.data;
  const page: Record<string, ReactNode> = { '': <TokenCa me={m} /> };
  return (
    <div className="wrap console">
      <aside className="side">
        <span className="label">Admin</span>
        {TABS.filter((t) => can(m, t[2])).map((t) => (
          <a key={t[0]} href={`/admin${t[0] ? `/${t[0]}` : ''}`} onClick={onLink} className={tab === t[0] ? 'on' : ''}>
            {t[1]}
          </a>
        ))}
        <span className="label">Session</span>
        <a href="#" onClick={(e) => (e.preventDefault(), void api('/api/admin/auth/logout', { method: 'POST', body: {} }).then(me.reload))}>
          Sign out
        </a>
        <span className="dim mono" style={{ padding: '6px 12px', fontSize: 11 }}>
          {m.admin_id.slice(0, 8)} · {m.role}
        </span>
      </aside>
      <main className="page">{page[tab] ?? page['']}</main>
    </div>
  );
}

interface TokenInfo {
  address: string;
  chain_id: number;
  chain_name: string;
  explorer_url?: string;
  dex_url?: string;
}

// Fixed listing details: only the CA is edited in the admin UI.
// Elysium (Kinetiq's Hyperliquid L2): mainnet chain ID 99901, HYPE gas, settles to HyperEVM.
const CHAIN = { chain_id: 99901, chain_name: 'Elysium', explorer_url: 'https://elysium.kinetiq.xyz/explorer' };

/** The token CA shown on the public site. Owner-only to change; every change is audited. */
function TokenCa({ me }: { me: AdminMe }) {
  const cur = useApi<{ token: TokenInfo | null }>('/api/admin/token');
  const [address, setAddress] = useState('');
  useEffect(() => {
    const t = cur.data?.token;
    if (t) setAddress(t.address);
  }, [cur.data]);
  const [saved, setSaved] = useState(false);
  const a = useAct(cur.reload);
  const owner = can(me, 'owner');
  const valid = /^0x[0-9a-fA-F]{40}$/.test(address.trim());
  const save = () =>
    a.run(async () => {
      await api('/api/admin/token', { method: 'PUT', body: { address: address.trim(), ...CHAIN } });
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    });
  const t = cur.data?.token;

  return (
    <>
      <Head title="Contract address" />
      <div className="card" style={{ display: 'grid', gap: 14, maxWidth: 680 }}>
        <label className="field">
          <span className="label">CA</span>
          <input
            className="input mono"
            placeholder="0x…"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && valid && owner && void save()}
            disabled={!owner}
            autoFocus
          />
        </label>
        {address.trim() && !valid && <span className="muted" style={{ fontSize: 13 }}>A CA starts with 0x followed by 40 characters.</span>}
        {a.err && <div className="notice bad">{a.err}</div>}
        {saved && <div className="notice">Saved. The website shows it within about 30 seconds.</div>}
        {owner && (
          <div className="row">
            <button className="btn primary" onClick={save} disabled={a.busy || !valid}>
              {a.busy ? 'Saving…' : 'Save CA'}
            </button>
            {t && (
              <button
                className="btn danger"
                onClick={() =>
                  void a.run(async () => {
                    await api('/api/admin/token', { method: 'DELETE', body: {} });
                    setAddress('');
                  })
                }
                disabled={a.busy}
              >
                Remove
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}

const Head = ({ title, sub, right }: { title: string; sub?: string; right?: ReactNode }) => (
  <div className="page-head">
    <div>
      <div className="label">Admin</div>
      <h1 className="h2" style={{ marginTop: 10 }}>
        {title}
      </h1>
      {sub && (
        <p className="muted" style={{ margin: '8px 0 0', maxWidth: 640 }}>
          {sub}
        </p>
      )}
    </div>
    {right}
  </div>
);

/** Run an action, surface errors, then refresh. */
function useAct(after?: () => void) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(undefined);
    try {
      await fn();
      after?.();
      return true;
    } catch (e) {
      setErr(errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, run, setErr };
}

// ---------------------------------------------------------------- sign in: SIWE (allow-listed wallet) then TOTP

/** DEV only: RFC 6238 code from a base32 secret, so the local stack can be driven without a phone. */
async function devTotp(secret: string): Promise<string> {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/=+$/, '').toUpperCase()) bits += A.indexOf(c).toString(2).padStart(5, '0');
  const key = Uint8Array.from(bits.match(/.{8}/g) ?? [], (b) => parseInt(b, 2));
  const ctr = new Uint8Array(8);
  let t = Math.floor(Date.now() / 30_000);
  for (let i = 7; i >= 0; i--, t = Math.floor(t / 256)) ctr[i] = t & 255;
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', k, ctr));
  const o = h[19]! & 15;
  const n = (((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!) % 1_000_000;
  return n.toString().padStart(6, '0');
}
const SECRET_KEY = 'admin.dev.totp';

function AdminSignIn({ onDone }: { onDone: () => void }) {
  const [dev, setDev] = useState<DevStack>();
  useEffect(() => void loadDevStack().then(setDev), []);
  const [step, setStep] = useState<'wallet' | 'totp'>('wallet');
  const [enroll, setEnroll] = useState<{ secret: string; otpauth_uri: string }>();
  const [code, setCode] = useState('');
  const a = useAct();
  const useDev = !hasInjectedWallet() && dev?.adminKey;
  const [methods, setMethods] = useState<{ wallet: boolean; password: boolean }>();
  useEffect(() => void api<{ wallet: boolean; password: boolean }>('/api/admin/auth/methods').then(setMethods, () => setMethods({ wallet: true, password: false })), []);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  const withPassword = () =>
    a.run(async () => {
      const r = await api<{ totp_required: boolean; enrollment?: { secret: string; otpauth_uri: string } }>('/api/admin/auth/password', { method: 'POST', body: { username, password } });
      setPassword('');
      if (!r.totp_required) return onDone();
      if (r.enrollment) setEnroll(r.enrollment);
      setStep('totp');
    });

  const wallet = () =>
    a.run(async () => {
      const w = useDev ? await connectDevKey(dev!, dev!.adminKey!) : await connectInjected();
      const r = await signIn<{ totp_required: true; enrollment?: { secret: string; otpauth_uri: string } }>(w, '/api/admin/auth');
      if (r.enrollment) {
        setEnroll(r.enrollment);
        if (dev) sessionStorage.setItem(SECRET_KEY, r.enrollment.secret);
      }
      setStep('totp');
    });
  const totp = () =>
    a.run(async () => {
      await api('/api/admin/auth/totp', { method: 'POST', body: { code } });
      onDone();
    });
  const devSecret = dev ? (enroll?.secret ?? sessionStorage.getItem(SECRET_KEY)) : null;

  return (
    <div className="signin">
      <div className="card">
        <span className="label">Admin</span>
        <h1 className="h2">{step === 'wallet' ? 'Operator sign-in.' : 'Two-factor code.'}</h1>
        {step === 'wallet' ? (
          <>
            <p className="muted" style={{ margin: 0 }}>
              Only {BRAND} operators can sign in here. After the password or wallet signature you also need a 6-digit TOTP code. Every change you make here is written to the audit log.
            </p>
            {a.err && <div className="notice bad">{a.err}</div>}
            {methods?.password && (
              <form
                style={{ display: 'grid', gap: 10 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (username && password) void withPassword();
                }}
              >
                <input className="input" autoComplete="username" placeholder="Username" value={username} onChange={(e) => setUsername(e.target.value)} />
                <input className="input" type="password" autoComplete="current-password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} />
                <button className="btn primary" type="submit" disabled={a.busy || !username || !password}>
                  {a.busy ? 'Checking…' : 'Sign in with password'}
                </button>
                <span className="label" style={{ textAlign: 'center' }}>
                  or
                </span>
              </form>
            )}
            <button className={methods?.password ? 'btn' : 'btn primary'} onClick={wallet} disabled={a.busy}>
              {a.busy ? 'Waiting for signature…' : useDev ? 'Sign in as local dev admin' : 'Connect admin wallet'}
            </button>
            {useDev && <div className="notice">DEV: signing with the local stack's bootstrap admin (public Anvil key #1). Never in a production build.</div>}
          </>
        ) : (
          <>
            {enroll ? (
              <div className="notice">
                First sign-in: add this secret to an authenticator app, then enter the current code.
                <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                  <Copy value={enroll.secret} label="Secret" />
                  <Copy value={enroll.otpauth_uri} label="URI" />
                </div>
              </div>
            ) : (
              <p className="muted" style={{ margin: 0 }}>
                Enter the current code from your authenticator app.
              </p>
            )}
            <div className="row">
              <input className="input mono" inputMode="numeric" maxLength={6} placeholder="123456" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} onKeyDown={(e) => e.key === 'Enter' && code.length === 6 && void totp()} />
              <button className="btn primary" onClick={totp} disabled={a.busy || code.length !== 6}>
                Verify
              </button>
            </div>
            {devSecret && (
              <button className="btn sm" onClick={() => void devTotp(devSecret).then(setCode)}>
                DEV: fill code from the enrolled secret
              </button>
            )}
            {a.err && <div className="notice bad">{a.err}</div>}
          </>
        )}
        <a className="muted" href="/" onClick={onLink} style={{ fontSize: 14 }}>
          ← Back to the site
        </a>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- review queue

interface ReviewQ {
  deposits: Array<{ ref: string; account_id: string; chain_id: number; asset_id: string; amount_raw: string; proposed_usd: string | null; note: string | null; tx_hash: string; created_at: string }>;
  claims: Array<{ ref: string; account_id: string; chain_id: number; epoch: string; amount_usd: string; note: string | null; created_at: string }>;
}
function Review({ me }: { me: AdminMe }) {
  const q = useApi<ReviewQ>('/api/admin/review');
  const [approve, setApprove] = useState<ReviewQ['deposits'][number]>();
  const [reject, setReject] = useState<string>();
  return (
    <>
      <Head title="Review queue" sub="Deposits the indexer held back (unpriced asset, above the auto-credit limit, or flagged) and credit claims waiting for a decision." right={<button className="btn sm" onClick={q.reload}>Refresh</button>} />
      <div className="card" style={{ padding: 0 }}>
        <div className="label" style={{ padding: '16px 16px 0' }}>
          Deposits
        </div>
        {!q.data?.deposits.length ? (
          <div className="empty">{q.loading ? 'Loading…' : q.error ? q.error.message : 'Nothing waiting. Good.'}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Ref</th>
                <th>Account</th>
                <th>Chain / asset</th>
                <th className="r">Raw amount</th>
                <th className="r">Proposed</th>
                <th>Note</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.deposits.map((d) => (
                <tr key={d.ref}>
                  <td className="mono">{short(d.ref, 4)}</td>
                  <td className="mono" title={d.account_id}>{d.account_id.slice(0, 8)}</td>
                  <td className="mono">
                    {d.chain_id} · {d.asset_id}
                  </td>
                  <td className="r num mono">{d.amount_raw}</td>
                  <td className="r num">{d.proposed_usd ? usd(d.proposed_usd) : <span className="badge warn">unpriced</span>}</td>
                  <td className="muted">{d.note ?? '—'}</td>
                  <td className="r">
                    {can(me, 'operator') && (
                      <span className="row" style={{ justifyContent: 'flex-end' }}>
                        <button className="btn sm primary" onClick={() => setApprove(d)}>
                          Approve
                        </button>
                        <button className="btn sm danger" onClick={() => setReject(d.ref)}>
                          Reject
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="card" style={{ padding: 0, marginTop: 16 }}>
        <div className="label" style={{ padding: '16px 16px 0' }}>
          Credit claims
        </div>
        {!q.data?.claims.length ? (
          <div className="empty">No claims waiting.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Ref</th>
                <th>Account</th>
                <th>Chain</th>
                <th>Epoch</th>
                <th className="r">Amount</th>
                <th>Note</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {q.data.claims.map((c) => (
                <tr key={c.ref}>
                  <td className="mono">{short(c.ref, 4)}</td>
                  <td className="mono" title={c.account_id}>{c.account_id.slice(0, 8)}</td>
                  <td className="mono">{c.chain_id}</td>
                  <td className="mono">{c.epoch}</td>
                  <td className="r num">{usd(c.amount_usd)}</td>
                  <td className="muted">{c.note ?? '—'}</td>
                  <td className="muted">{when(c.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {approve && <ApproveModal dep={approve} onClose={() => setApprove(undefined)} onDone={q.reload} />}
      {reject && <RejectModal refId={reject} onClose={() => setReject(undefined)} onDone={q.reload} />}
    </>
  );
}

function ApproveModal({ dep, onClose, onDone }: { dep: ReviewQ['deposits'][number]; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState(dep.proposed_usd ?? '');
  const a = useAct(() => (onDone(), onClose()));
  return (
    <Modal title="Approve deposit" onClose={onClose}>
      <p className="muted" style={{ margin: 0 }}>
        Credits account {dep.account_id.slice(0, 8)} through the ledger (idempotent on the deposit ref). {dep.proposed_usd ? 'Leave the value to accept the indexer price.' : 'This asset has no price feed: set the USD value.'}
      </p>
      <label className="field">
        <span className="label">USD value</span>
        <input className="input mono" value={v} onChange={(e) => setV(e.target.value)} placeholder="25.00" />
      </label>
      {a.err && <div className="notice bad">{a.err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={a.busy || (!dep.proposed_usd && !v)} onClick={() => void a.run(() => api(`/api/admin/deposits/${encodeURIComponent(dep.ref)}/approve`, { method: 'POST', body: v && v !== dep.proposed_usd ? { usd: v } : {} }))}>
          Credit {v ? usd(v) : ''}
        </button>
      </div>
    </Modal>
  );
}

function RejectModal({ refId, onClose, onDone }: { refId: string; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState('');
  const a = useAct(() => (onDone(), onClose()));
  return (
    <Modal title="Reject deposit" onClose={onClose}>
      <label className="field">
        <span className="label">Reason (kept in the audit log)</span>
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. sanctioned source" />
      </label>
      {a.err && <div className="notice bad">{a.err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn danger" disabled={a.busy || note.trim().length < 3} onClick={() => void a.run(() => api(`/api/admin/deposits/${encodeURIComponent(refId)}/reject`, { method: 'POST', body: { note } }))}>
          Reject
        </button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- models & versioned prices

interface Price {
  version: number;
  in_per_1m_usd: string;
  out_per_1m_usd: string;
  unit_price_usd: string;
  list_price_usd: string | null;
  list_source: string | null;
  effective_from: string;
}
interface ModelRow {
  id: string;
  name: string;
  maker: string;
  kind: 'chat' | 'embedding' | 'image' | 'video' | 'audio';
  context: number;
  maxOutput: number;
  family: 'openai' | 'anthropic' | 'google' | 'generic';
  vision: boolean;
  tools: boolean;
  freeTrial: boolean;
  sealed: boolean;
  enabled: boolean;
  version: number;
  prices: Price[];
}

function Models({ me }: { me: AdminMe }) {
  const q = useApi<{ data: ModelRow[] }>('/api/admin/models');
  const [edit, setEdit] = useState<ModelRow | 'new'>();
  const [price, setPrice] = useState<ModelRow>();
  const [open, setOpen] = useState<string>();
  const op = can(me, 'operator');
  return (
    <>
      <Head
        title="Models & prices"
        sub="Prices are versioned: publishing creates a new version (optionally in the future) and old versions are never edited, so every past call stays reproducible."
        right={op && <button className="btn primary sm" onClick={() => setEdit('new')}>Add model</button>}
      />
      <div className="card" style={{ padding: 0 }}>
        {!q.data?.data.length ? (
          <div className="empty">{q.loading ? 'Loading…' : (q.error?.message ?? 'No models yet.')}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Kind</th>
                <th>Flags</th>
                <th className="r">Input / 1M</th>
                <th className="r">Output / 1M</th>
                <th className="r">Price v.</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.data.map((m) => {
                const cur = m.prices.find((p) => new Date(p.effective_from) <= new Date()) ?? m.prices[0];
                const scheduled = m.prices.filter((p) => new Date(p.effective_from) > new Date()).length;
                return [
                  <tr key={m.id}>
                    <td>
                      <div>{m.name}</div>
                      <div className="dim mono" style={{ fontSize: 12 }}>
                        {m.id} · {m.maker}
                      </div>
                    </td>
                    <td className="mono">{m.kind}</td>
                    <td>
                      <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                        <span className={`badge ${m.enabled ? 'ok' : 'bad'}`}>{m.enabled ? 'on' : 'off'}</span>
                        {m.sealed && <span className="badge">sealed</span>}
                        {m.freeTrial && <span className="badge">trial</span>}
                        {m.vision && <span className="badge">vision</span>}
                        {m.tools && <span className="badge">tools</span>}
                      </span>
                    </td>
                    <td className="r num">{cur ? usd(cur.in_per_1m_usd) : '—'}</td>
                    <td className="r num">{cur ? usd(cur.out_per_1m_usd) : '—'}</td>
                    <td className="r mono">
                      {cur ? `v${cur.version}` : '—'}
                      {scheduled > 0 && <span className="badge warn" style={{ marginLeft: 6 }}>+{scheduled} scheduled</span>}
                    </td>
                    <td className="r">
                      <span className="row" style={{ justifyContent: 'flex-end' }}>
                        <button className="btn sm" onClick={() => setOpen(open === m.id ? undefined : m.id)}>
                          History
                        </button>
                        {op && (
                          <>
                            <button className="btn sm" onClick={() => setEdit(m)}>
                              Edit
                            </button>
                            <button className="btn sm primary" onClick={() => setPrice(m)}>
                              New price
                            </button>
                          </>
                        )}
                      </span>
                    </td>
                  </tr>,
                  open === m.id && (
                    <tr key={`${m.id}-h`}>
                      <td colSpan={7} style={{ background: 'var(--bg-2, transparent)' }}>
                        {m.prices.length === 0 ? (
                          <span className="muted">No price published — calls to this model are refused.</span>
                        ) : (
                          <table className="table">
                            <thead>
                              <tr>
                                <th>Version</th>
                                <th>Effective from</th>
                                <th className="r">In / 1M</th>
                                <th className="r">Out / 1M</th>
                                <th className="r">Unit</th>
                                <th className="r">List price</th>
                              </tr>
                            </thead>
                            <tbody>
                              {m.prices.map((p) => (
                                <tr key={p.version}>
                                  <td className="mono">v{p.version}</td>
                                  <td>{when(p.effective_from)}</td>
                                  <td className="r num">{usd(p.in_per_1m_usd)}</td>
                                  <td className="r num">{usd(p.out_per_1m_usd)}</td>
                                  <td className="r num">{usd(p.unit_price_usd)}</td>
                                  <td className="r num">
                                    {p.list_price_usd ? usd(p.list_price_usd) : '—'} {p.list_source && <span className="dim">({p.list_source})</span>}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </td>
                    </tr>
                  ),
                ];
              })}
            </tbody>
          </table>
        )}
      </div>
      {edit && <ModelModal model={edit === 'new' ? undefined : edit} onClose={() => setEdit(undefined)} onDone={q.reload} />}
      {price && <PriceModal model={price} onClose={() => setPrice(undefined)} onDone={q.reload} />}
    </>
  );
}

const Check = ({ label, v, set }: { label: string; v: boolean; set: (b: boolean) => void }) => (
  <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
    <input type="checkbox" checked={v} onChange={(e) => set(e.target.checked)} />
    <span>{label}</span>
  </label>
);

function ModelModal({ model, onClose, onDone }: { model: ModelRow | undefined; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({
    id: model?.id ?? '',
    name: model?.name ?? '',
    maker: model?.maker ?? '',
    kind: model?.kind ?? 'chat',
    context: String(model?.context ?? 128000),
    max_output: String(model?.maxOutput ?? 4096),
    family: model?.family ?? 'generic',
    vision: model?.vision ?? false,
    tools: model?.tools ?? false,
    free_trial: model?.freeTrial ?? false,
    sealed: model?.sealed ?? false,
    enabled: model?.enabled ?? true,
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));
  const a = useAct(() => (onDone(), onClose()));
  const save = () =>
    a.run(() =>
      api(`/api/admin/models/${encodeURIComponent(f.id)}`, {
        method: 'PUT',
        body: { name: f.name, maker: f.maker, kind: f.kind, context: Number(f.context), max_output: Number(f.max_output), family: f.family, vision: f.vision, tools: f.tools, free_trial: f.free_trial, sealed: f.sealed, enabled: f.enabled },
      }),
    );
  return (
    <Modal title={model ? `Edit ${model.id}` : 'Add model'} onClose={onClose}>
      <div className="grid2f">
        <label className="field">
          <span className="label">Model id</span>
          <input className="input mono" value={f.id} disabled={Boolean(model)} onChange={(e) => set('id', e.target.value.toLowerCase())} placeholder="maker/model-name" />
        </label>
        <label className="field">
          <span className="label">Display name</span>
          <input className="input" value={f.name} onChange={(e) => set('name', e.target.value)} />
        </label>
        <label className="field">
          <span className="label">Maker</span>
          <input className="input" value={f.maker} onChange={(e) => set('maker', e.target.value)} />
        </label>
        <label className="field">
          <span className="label">Kind</span>
          <select className="input" value={f.kind} onChange={(e) => set('kind', e.target.value as ModelRow['kind'])}>
            {['chat', 'embedding', 'image', 'video', 'audio'].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="label">Context (tokens)</span>
          <input className="input mono" inputMode="numeric" value={f.context} onChange={(e) => set('context', e.target.value.replace(/\D/g, ''))} />
        </label>
        <label className="field">
          <span className="label">Max output</span>
          <input className="input mono" inputMode="numeric" value={f.max_output} onChange={(e) => set('max_output', e.target.value.replace(/\D/g, ''))} />
        </label>
        <label className="field">
          <span className="label">Wire family</span>
          <select className="input" value={f.family} onChange={(e) => set('family', e.target.value as ModelRow['family'])}>
            {['openai', 'anthropic', 'google', 'generic'].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="row" style={{ flexWrap: 'wrap', gap: 18 }}>
        <Check label="Enabled" v={f.enabled} set={(b) => set('enabled', b)} />
        <Check label="Vision" v={f.vision} set={(b) => set('vision', b)} />
        <Check label="Tools" v={f.tools} set={(b) => set('tools', b)} />
        <Check label="Free trial" v={f.free_trial} set={(b) => set('free_trial', b)} />
        <Check label="Sealed (TEE only)" v={f.sealed} set={(b) => set('sealed', b)} />
      </div>
      {a.err && <div className="notice bad">{a.err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={a.busy || !f.id || !f.name || !f.maker} onClick={save}>
          Save
        </button>
      </div>
    </Modal>
  );
}

function PriceModal({ model, onClose, onDone }: { model: ModelRow; onClose: () => void; onDone: () => void }) {
  const cur = model.prices[0];
  const [f, setF] = useState({ in: cur?.in_per_1m_usd ?? '', out: cur?.out_per_1m_usd ?? '', unit: cur?.unit_price_usd ?? '', list: cur?.list_price_usd ?? '', src: cur?.list_source ?? '', from: '' });
  const set = (k: keyof typeof f, v: string) => setF((s) => ({ ...s, [k]: v }));
  const a = useAct(() => (onDone(), onClose()));
  const save = () =>
    a.run(() =>
      api(`/api/admin/models/${encodeURIComponent(model.id)}/prices`, {
        method: 'POST',
        body: {
          in_per_1m_usd: f.in || '0',
          out_per_1m_usd: f.out || '0',
          ...(f.unit ? { unit_price_usd: f.unit } : {}),
          ...(f.list ? { list_price_usd: f.list } : {}),
          ...(f.src ? { list_source: f.src } : {}),
          ...(f.from ? { effective_from: new Date(f.from).toISOString() } : {}),
        },
      }),
    );
  return (
    <Modal title={`New price · ${model.id}`} onClose={onClose}>
      <p className="muted" style={{ margin: 0 }}>
        Publishes v{(cur?.version ?? 0) + 1}. Amounts are exact decimal USD (stored as integer micro-USD).
      </p>
      <div className="grid2f">
        <label className="field">
          <span className="label">Input per 1M tokens</span>
          <input className="input mono" value={f.in} onChange={(e) => set('in', e.target.value)} placeholder="0.50" />
        </label>
        <label className="field">
          <span className="label">Output per 1M tokens</span>
          <input className="input mono" value={f.out} onChange={(e) => set('out', e.target.value)} placeholder="1.50" />
        </label>
        <label className="field">
          <span className="label">Unit price (image / job)</span>
          <input className="input mono" value={f.unit} onChange={(e) => set('unit', e.target.value)} placeholder="optional" />
        </label>
        <label className="field">
          <span className="label">Effective from</span>
          <input className="input mono" type="datetime-local" value={f.from} onChange={(e) => set('from', e.target.value)} />
        </label>
        <label className="field">
          <span className="label">Reference list price</span>
          <input className="input mono" value={f.list} onChange={(e) => set('list', e.target.value)} placeholder="optional" />
        </label>
        <label className="field">
          <span className="label">List price source</span>
          <input className="input" value={f.src} onChange={(e) => set('src', e.target.value)} placeholder="optional" />
        </label>
      </div>
      {a.err && <div className="notice bad">{a.err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={a.busy} onClick={save}>
          Publish {f.from ? 'scheduled' : 'now'}
        </button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- providers & routes

interface ProvRow {
  id: string;
  kind: string;
  baseUrl: string;
  enabled: boolean;
}
interface RouteRow {
  model_id: string;
  provider_id: string;
  upstream_model: string;
  priority: number;
  weight: number;
  enabled: boolean;
  cost_in_per_1m_usd: string;
  cost_out_per_1m_usd: string;
}
function Providers({ me }: { me: AdminMe }) {
  const q = useApi<{ providers: ProvRow[]; routes: RouteRow[] }>('/api/admin/providers');
  const models = useApi<{ data: ModelRow[] }>('/api/admin/models');
  const [prov, setProv] = useState<ProvRow | 'new'>();
  const [route, setRoute] = useState<RouteRow | 'new'>();
  return (
    <>
      <Head title="Providers & routes" sub="Upstream credentials live only in the gateway's secret store and never pass through this page. Routes pick a provider per model by priority, then weight." />
      <div className="card" style={{ padding: 0 }}>
        <div className="row" style={{ padding: '16px 16px 0', justifyContent: 'space-between' }}>
          <span className="label">Providers</span>
          {can(me, 'owner') && (
            <button className="btn sm" onClick={() => setProv('new')}>
              Add provider
            </button>
          )}
        </div>
        {!q.data?.providers.length ? (
          <div className="empty">{q.loading ? 'Loading…' : (q.error?.message ?? 'No providers.')}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Id</th>
                <th>Kind</th>
                <th>Base URL</th>
                <th>State</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.providers.map((p) => (
                <tr key={p.id}>
                  <td className="mono">{p.id}</td>
                  <td className="mono">{p.kind}</td>
                  <td className="mono muted">{p.baseUrl}</td>
                  <td>
                    <span className={`badge ${p.enabled ? 'ok' : 'bad'}`}>{p.enabled ? 'enabled' : 'disabled'}</span>
                  </td>
                  <td className="r">
                    {can(me, 'owner') && (
                      <button className="btn sm" onClick={() => setProv(p)}>
                        Edit
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="card" style={{ padding: 0, marginTop: 16 }}>
        <div className="row" style={{ padding: '16px 16px 0', justifyContent: 'space-between' }}>
          <span className="label">Routes</span>
          {can(me, 'operator') && (
            <button className="btn sm" onClick={() => setRoute('new')}>
              Add route
            </button>
          )}
        </div>
        {!q.data?.routes.length ? (
          <div className="empty">No routes.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Provider</th>
                <th>Upstream model</th>
                <th className="r">Prio / weight</th>
                <th className="r">Cost in / out</th>
                <th>State</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.routes.map((r) => (
                <tr key={`${r.model_id}|${r.provider_id}`}>
                  <td className="mono">{r.model_id}</td>
                  <td className="mono">{r.provider_id}</td>
                  <td className="mono muted">{r.upstream_model}</td>
                  <td className="r mono">
                    {r.priority} / {r.weight}
                  </td>
                  <td className="r num">
                    {usd(r.cost_in_per_1m_usd)} / {usd(r.cost_out_per_1m_usd)}
                  </td>
                  <td>
                    <span className={`badge ${r.enabled ? 'ok' : 'bad'}`}>{r.enabled ? 'on' : 'off'}</span>
                  </td>
                  <td className="r">
                    {can(me, 'operator') && (
                      <button className="btn sm" onClick={() => setRoute(r)}>
                        Edit
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {prov && <ProviderModal p={prov === 'new' ? undefined : prov} onClose={() => setProv(undefined)} onDone={q.reload} />}
      {route && <RouteModal r={route === 'new' ? undefined : route} models={models.data?.data.map((m) => m.id) ?? []} providers={q.data?.providers.map((p) => p.id) ?? []} onClose={() => setRoute(undefined)} onDone={q.reload} />}
    </>
  );
}

function ProviderModal({ p, onClose, onDone }: { p: ProvRow | undefined; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ id: p?.id ?? '', kind: p?.kind ?? 'openai_compat', base_url: p?.baseUrl ?? 'https://', enabled: p?.enabled ?? true });
  const a = useAct(() => (onDone(), onClose()));
  return (
    <Modal title={p ? `Edit provider ${p.id}` : 'Add provider'} onClose={onClose}>
      <div className="grid2f">
        <label className="field">
          <span className="label">Id</span>
          <input className="input mono" value={f.id} disabled={Boolean(p)} onChange={(e) => setF({ ...f, id: e.target.value })} />
        </label>
        <label className="field">
          <span className="label">Kind</span>
          <select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
            {['openai_compat', 'anthropic', 'google', 'media_async', 'tee', 'mock'].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="field">
        <span className="label">Base URL</span>
        <input className="input mono" value={f.base_url} onChange={(e) => setF({ ...f, base_url: e.target.value })} />
      </label>
      <Check label="Enabled" v={f.enabled} set={(b) => setF({ ...f, enabled: b })} />
      <div className="notice">The API key for this provider is set in the gateway's secret store, not here.</div>
      {a.err && <div className="notice bad">{a.err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={a.busy || !f.id} onClick={() => void a.run(() => api(`/api/admin/providers/${encodeURIComponent(f.id)}`, { method: 'PUT', body: { kind: f.kind, base_url: f.base_url, enabled: f.enabled } }))}>
          Save
        </button>
      </div>
    </Modal>
  );
}

function RouteModal({ r, models, providers, onClose, onDone }: { r: RouteRow | undefined; models: string[]; providers: string[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({
    model_id: r?.model_id ?? models[0] ?? '',
    provider_id: r?.provider_id ?? providers[0] ?? '',
    upstream_model: r?.upstream_model ?? '',
    priority: String(r?.priority ?? 0),
    weight: String(r?.weight ?? 1),
    enabled: r?.enabled ?? true,
    cin: r?.cost_in_per_1m_usd ?? '0',
    cout: r?.cost_out_per_1m_usd ?? '0',
  });
  const a = useAct(() => (onDone(), onClose()));
  const save = () =>
    a.run(() =>
      api('/api/admin/routes', {
        method: 'PUT',
        body: { model_id: f.model_id, provider_id: f.provider_id, upstream_model: f.upstream_model, priority: Number(f.priority), weight: Number(f.weight), enabled: f.enabled, cost_in_per_1m_usd: f.cin, cost_out_per_1m_usd: f.cout },
      }),
    );
  return (
    <Modal title={r ? 'Edit route' : 'Add route'} onClose={onClose}>
      <div className="grid2f">
        <label className="field">
          <span className="label">Model</span>
          <select className="input mono" value={f.model_id} disabled={Boolean(r)} onChange={(e) => setF({ ...f, model_id: e.target.value })}>
            {models.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="label">Provider</span>
          <select className="input mono" value={f.provider_id} disabled={Boolean(r)} onChange={(e) => setF({ ...f, provider_id: e.target.value })}>
            {providers.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="label">Upstream model name</span>
          <input className="input mono" value={f.upstream_model} onChange={(e) => setF({ ...f, upstream_model: e.target.value })} />
        </label>
        <label className="field">
          <span className="label">Priority (0 = first) / weight</span>
          <span className="row">
            <input className="input mono" value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value.replace(/\D/g, '') })} />
            <input className="input mono" value={f.weight} onChange={(e) => setF({ ...f, weight: e.target.value.replace(/\D/g, '') })} />
          </span>
        </label>
        <label className="field">
          <span className="label">Our cost in / 1M</span>
          <input className="input mono" value={f.cin} onChange={(e) => setF({ ...f, cin: e.target.value })} />
        </label>
        <label className="field">
          <span className="label">Our cost out / 1M</span>
          <input className="input mono" value={f.cout} onChange={(e) => setF({ ...f, cout: e.target.value })} />
        </label>
      </div>
      <Check label="Enabled" v={f.enabled} set={(b) => setF({ ...f, enabled: b })} />
      {a.err && <div className="notice bad">{a.err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={a.busy || !f.model_id || !f.provider_id || !f.upstream_model} onClick={save}>
          Save
        </button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- promo codes

interface PromoRow {
  id: string;
  label: string;
  amount_usd: string;
  maxRedemptions: number;
  redeemed: number;
  expiresAt: string | null;
  sybilRules: { min_wallet_age_days?: number; min_tx_count?: number; chain_id?: number; account_created_before_code?: boolean };
  disabled: boolean;
  createdAt: string;
}
function Promo({ me }: { me: AdminMe }) {
  const q = useApi<{ data: PromoRow[] }>('/api/admin/promo');
  const [create, setCreate] = useState(false);
  const a = useAct(q.reload);
  const rules = (r: PromoRow['sybilRules']) =>
    [r.min_wallet_age_days && `wallet ≥ ${r.min_wallet_age_days}d`, r.min_tx_count && `≥ ${r.min_tx_count} tx`, r.chain_id && `chain ${r.chain_id}`, r.account_created_before_code && 'existing accounts only'].filter(Boolean).join(' · ') || 'none';
  return (
    <>
      <Head title="Promo codes" sub="Only an HMAC of each code is stored, so a code is shown once when created. Sybil rules check wallet age and activity on chain at redemption." right={can(me, 'operator') && <button className="btn primary sm" onClick={() => setCreate(true)}>Create code</button>} />
      {a.err && <div className="notice bad">{a.err}</div>}
      <div className="card" style={{ padding: 0 }}>
        {!q.data?.data.length ? (
          <div className="empty">{q.loading ? 'Loading…' : (q.error?.message ?? 'No promo codes yet.')}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Label</th>
                <th className="r">Amount</th>
                <th className="r">Redeemed</th>
                <th>Sybil rules</th>
                <th>Expires</th>
                <th>State</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.data.map((p) => (
                <tr key={p.id}>
                  <td>
                    {p.label}
                    <div className="dim mono" style={{ fontSize: 12 }}>
                      {p.id}
                    </div>
                  </td>
                  <td className="r num">{usd(p.amount_usd)}</td>
                  <td className="r mono">
                    {p.redeemed} / {p.maxRedemptions}
                  </td>
                  <td className="muted">{rules(p.sybilRules)}</td>
                  <td className="muted">{when(p.expiresAt)}</td>
                  <td>
                    <span className={`badge ${p.disabled ? 'bad' : 'ok'}`}>{p.disabled ? 'disabled' : 'live'}</span>
                  </td>
                  <td className="r">
                    {can(me, 'operator') && (
                      <button className="btn sm" disabled={a.busy} onClick={() => void a.run(() => api(`/api/admin/promo/${p.id}`, { method: 'PATCH', body: { disabled: !p.disabled } }))}>
                        {p.disabled ? 'Enable' : 'Disable'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {create && <PromoModal onClose={() => setCreate(false)} onDone={q.reload} />}
    </>
  );
}

function PromoModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ label: '', amount: '5.00', max: '100', code: '', expires: '', age: '', txs: '', chain: '', existing: false });
  const [shown, setShown] = useState<string>();
  const a = useAct(onDone);
  const save = () =>
    a.run(async () => {
      const r = await api<{ code: string }>('/api/admin/promo', {
        method: 'POST',
        body: {
          label: f.label,
          amount_usd: f.amount,
          max_redemptions: Number(f.max),
          ...(f.code ? { code: f.code } : {}),
          ...(f.expires ? { expires_at: new Date(f.expires).toISOString() } : {}),
          sybil_rules: {
            ...(f.age ? { min_wallet_age_days: Number(f.age) } : {}),
            ...(f.txs ? { min_tx_count: Number(f.txs) } : {}),
            ...(f.chain ? { chain_id: Number(f.chain) } : {}),
            ...(f.existing ? { account_created_before_code: true } : {}),
          },
        },
      });
      setShown(r.code);
    });
  return (
    <Modal title={shown ? 'Code created' : 'Create promo code'} onClose={onClose}>
      {shown ? (
        <>
          <div className="notice">Store this code now. Only its HMAC is kept; it cannot be shown again.</div>
          <Copy value={shown} />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn primary" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="grid2f">
            <label className="field">
              <span className="label">Label</span>
              <input className="input" value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} placeholder="launch week" />
            </label>
            <label className="field">
              <span className="label">Credit (USD)</span>
              <input className="input mono" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
            </label>
            <label className="field">
              <span className="label">Max redemptions</span>
              <input className="input mono" value={f.max} onChange={(e) => setF({ ...f, max: e.target.value.replace(/\D/g, '') })} />
            </label>
            <label className="field">
              <span className="label">Expires</span>
              <input className="input mono" type="datetime-local" value={f.expires} onChange={(e) => setF({ ...f, expires: e.target.value })} />
            </label>
            <label className="field">
              <span className="label">Code (blank = generate)</span>
              <input className="input mono" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
            </label>
            <label className="field">
              <span className="label">Chain id for wallet rules</span>
              <input className="input mono" value={f.chain} onChange={(e) => setF({ ...f, chain: e.target.value.replace(/\D/g, '') })} placeholder="optional" />
            </label>
            <label className="field">
              <span className="label">Min wallet age (days)</span>
              <input className="input mono" value={f.age} onChange={(e) => setF({ ...f, age: e.target.value.replace(/\D/g, '') })} placeholder="optional" />
            </label>
            <label className="field">
              <span className="label">Min transaction count</span>
              <input className="input mono" value={f.txs} onChange={(e) => setF({ ...f, txs: e.target.value.replace(/\D/g, '') })} placeholder="optional" />
            </label>
          </div>
          <Check label="Only accounts that existed before this code" v={f.existing} set={(b) => setF({ ...f, existing: b })} />
          {a.err && <div className="notice bad">{a.err}</div>}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" disabled={a.busy || !f.label || !f.amount || !f.max} onClick={save}>
              Create
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- kill switches

type PauseMap = Record<string, { paused: boolean; reason: string | null; updated_at: string | null; description: string }>;
function Pauses({ me }: { me: AdminMe }) {
  const q = useApi<PauseMap>('/api/admin/pauses');
  const [flip, setFlip] = useState<[string, boolean]>();
  const [reason, setReason] = useState('');
  const a = useAct(() => (q.reload(), setFlip(undefined), setReason('')));
  return (
    <>
      <Head title="Kill switches" sub="Each switch stops one part of the system within seconds. Flips are audited and need a reason. Money already in the ledger is never touched." right={<button className="btn sm" onClick={q.reload}>Refresh</button>} />
      <div className="card" style={{ padding: 0 }}>
        {!q.data ? (
          <div className="empty">{q.loading ? 'Loading…' : q.error?.message}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Switch</th>
                <th>What it stops</th>
                <th>State</th>
                <th>Last change</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {Object.entries(q.data).map(([name, s]) => (
                <tr key={name}>
                  <td className="mono">{name}</td>
                  <td className="muted">{s.description}</td>
                  <td>
                    <span className={`badge ${s.paused ? 'bad' : 'ok'}`}>{s.paused ? 'paused' : 'running'}</span>
                    {s.reason && (
                      <div className="dim" style={{ fontSize: 12, marginTop: 4 }}>
                        {s.reason}
                      </div>
                    )}
                  </td>
                  <td className="muted">{when(s.updated_at)}</td>
                  <td className="r">
                    {can(me, 'operator') && (
                      <button className={`btn sm ${s.paused ? 'primary' : 'danger'}`} onClick={() => setFlip([name, !s.paused])}>
                        {s.paused ? 'Resume' : 'Pause'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {flip && (
        <Modal title={`${flip[1] ? 'Pause' : 'Resume'} ${flip[0]}`} onClose={() => setFlip(undefined)}>
          <label className="field">
            <span className="label">Reason (public on the status page while paused)</span>
            <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. upstream incident" autoFocus />
          </label>
          {a.err && <div className="notice bad">{a.err}</div>}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" onClick={() => setFlip(undefined)}>
              Cancel
            </button>
            <button className={`btn ${flip[1] ? 'danger' : 'primary'}`} disabled={a.busy || reason.trim().length < 3} onClick={() => void a.run(() => api(`/api/admin/pauses/${flip[0]}`, { method: 'PUT', body: { paused: flip[1], reason } }))}>
              {flip[1] ? 'Pause now' : 'Resume now'}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

// ---------------------------------------------------------------- accounts (owner)

function Accounts() {
  const [id, setId] = useState('');
  const [status, setStatus] = useState<'suspended' | 'active'>('suspended');
  const [reason, setReason] = useState('');
  const [ok, setOk] = useState<string>();
  const a = useAct();
  return (
    <>
      <Head title="Accounts" sub="Accounts are identified only by their id, as shown in the review queue and audit log (addresses are stored encrypted and are not searchable here). Suspending stops new calls and keys; balances stay in the ledger." />
      <div className="card" style={{ display: 'grid', gap: 14, maxWidth: 560 }}>
        <div className="grid2f">
          <label className="field">
            <span className="label">Account id</span>
            <input className="input mono" value={id} onChange={(e) => setId(e.target.value.trim().toLowerCase())} placeholder="account uuid" />
          </label>
          <label className="field">
            <span className="label">New status</span>
            <select className="input" value={status} onChange={(e) => setStatus(e.target.value as 'active' | 'suspended')}>
              <option value="suspended">suspended</option>
              <option value="active">active</option>
            </select>
          </label>
        </div>
        <label className="field">
          <span className="label">Reason (audit log)</span>
          <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        {a.err && <div className="notice bad">{a.err}</div>}
        {ok && <div className="notice">{ok}</div>}
        <div className="row">
          <button
            className={`btn ${status === 'suspended' ? 'danger' : 'primary'}`}
            disabled={a.busy || !/^[0-9a-f-]{36}$/.test(id) || reason.trim().length < 3}
            onClick={() => void a.run(async () => (await api(`/api/admin/accounts/${id}/status`, { method: 'POST', body: { status, reason } }), setOk(`Account ${short(id, 4)} is now ${status}.`)))}
          >
            {status === 'suspended' ? 'Suspend account' : 'Reactivate account'}
          </button>
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- admins

interface AdminRow {
  id: string;
  role: Role;
  totpEnrolled: boolean;
  disabledAt: string | null;
  createdAt: string;
}
function Admins({ me }: { me: AdminMe }) {
  const q = useApi<{ data: AdminRow[] }>('/api/admin/admins');
  const [addr, setAddr] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const a = useAct(q.reload);
  const owner = can(me, 'owner');
  const patch = (id: string, body: object) => void a.run(() => api(`/api/admin/admins/${id}`, { method: 'PATCH', body }));
  return (
    <>
      <Head title="Admins" sub="Admin wallets are stored as an HMAC only. Owners manage roles; operators change catalog, routes, promo and switches; viewers read." />
      {owner && (
        <div className="card row" style={{ marginBottom: 16, flexWrap: 'wrap' }}>
          <input className="input mono" style={{ flex: '1 1 320px' }} value={addr} onChange={(e) => setAddr(e.target.value.trim())} placeholder="0x… wallet to allow-list" />
          <select className="input" style={{ width: 140 }} value={role} onChange={(e) => setRole(e.target.value as Role)}>
            <option>viewer</option>
            <option>operator</option>
            <option>owner</option>
          </select>
          <button className="btn primary" disabled={a.busy || !/^0x[0-9a-fA-F]{40}$/.test(addr)} onClick={() => void a.run(async () => (await api('/api/admin/admins', { method: 'POST', body: { address: addr, role } }), setAddr('')))}>
            Add admin
          </button>
        </div>
      )}
      {a.err && <div className="notice bad">{a.err}</div>}
      <div className="card" style={{ padding: 0 }}>
        {!q.data?.data.length ? (
          <div className="empty">{q.loading ? 'Loading…' : q.error?.message}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Id</th>
                <th>Role</th>
                <th>TOTP</th>
                <th>State</th>
                <th>Added</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.data.map((x) => (
                <tr key={x.id}>
                  <td className="mono">
                    <span title={x.id}>{x.id.slice(0, 8)}</span> {x.id === me.admin_id && <span className="badge">you</span>}
                  </td>
                  <td>
                    {owner && x.id !== me.admin_id ? (
                      <select className="input" style={{ width: 130, padding: '6px 8px' }} value={x.role} onChange={(e) => patch(x.id, { role: e.target.value })}>
                        <option>viewer</option>
                        <option>operator</option>
                        <option>owner</option>
                      </select>
                    ) : (
                      <span className="mono">{x.role}</span>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${x.totpEnrolled ? 'ok' : 'warn'}`}>{x.totpEnrolled ? 'enrolled' : 'pending'}</span>
                  </td>
                  <td>
                    <span className={`badge ${x.disabledAt ? 'bad' : 'ok'}`}>{x.disabledAt ? 'disabled' : 'active'}</span>
                  </td>
                  <td className="muted">{when(x.createdAt)}</td>
                  <td className="r">
                    {owner && x.id !== me.admin_id && (
                      <span className="row" style={{ justifyContent: 'flex-end' }}>
                        <button className="btn sm" disabled={a.busy} onClick={() => patch(x.id, { reset_totp: true })}>
                          Reset TOTP
                        </button>
                        <button className={`btn sm ${x.disabledAt ? '' : 'danger'}`} disabled={a.busy} onClick={() => patch(x.id, { disabled: !x.disabledAt })}>
                          {x.disabledAt ? 'Enable' : 'Disable'}
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- audit log

interface AuditRow {
  id: string;
  actor: string;
  actor_id: string | null;
  action: string;
  target: string | null;
  diff: unknown;
  created_at: string;
}
function Audit() {
  const [action, setAction] = useState('');
  const [target, setTarget] = useState('');
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [open, setOpen] = useState<string>();
  const a = useAct();
  const load = (before?: string) =>
    a.run(async () => {
      const qs = new URLSearchParams({ limit: '50', ...(action ? { action } : {}), ...(target ? { target } : {}), ...(before ? { before } : {}) });
      const r = await api<{ data: AuditRow[]; next_before: string | null }>(`/api/admin/audit/search?${qs}`);
      setRows((x) => (before ? [...x, ...r.data] : r.data));
      setNext(r.next_before);
    });
  useEffect(() => void load(), []);
  return (
    <>
      <Head title="Audit log" sub="Append-only record of every admin and system change. Diffs never contain prompts, completions, keys or plaintext addresses." />
      <div className="card row" style={{ marginBottom: 16, flexWrap: 'wrap' }}>
        <input className="input mono" style={{ flex: '1 1 200px' }} value={action} onChange={(e) => setAction(e.target.value)} placeholder="action prefix, e.g. price. or pause." onKeyDown={(e) => e.key === 'Enter' && void load()} />
        <input className="input mono" style={{ flex: '1 1 200px' }} value={target} onChange={(e) => setTarget(e.target.value)} placeholder="target" onKeyDown={(e) => e.key === 'Enter' && void load()} />
        <button className="btn primary" disabled={a.busy} onClick={() => void load()}>
          Search
        </button>
      </div>
      {a.err && <div className="notice bad">{a.err}</div>}
      <div className="card" style={{ padding: 0 }}>
        {!rows.length ? (
          <div className="empty">{a.busy ? 'Loading…' : 'No entries.'}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Target</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => [
                <tr key={r.id}>
                  <td className="muted num">{when(r.created_at)}</td>
                  <td className="mono">
                    {r.actor}
                    {r.actor_id ? ` ${r.actor_id.slice(0, 8)}` : ''}
                  </td>
                  <td className="mono">{r.action}</td>
                  <td className="mono muted">{r.target ? short(r.target, 10) : '—'}</td>
                  <td className="r">
                    {r.diff !== null && r.diff !== undefined && (
                      <button className="btn sm" onClick={() => setOpen(open === r.id ? undefined : r.id)}>
                        {open === r.id ? 'Hide' : 'Diff'}
                      </button>
                    )}
                  </td>
                </tr>,
                open === r.id && (
                  <tr key={`${r.id}-d`}>
                    <td colSpan={5}>
                      <pre className="code" style={{ margin: 0, maxHeight: 320, overflow: 'auto' }}>
                        {JSON.stringify(r.diff, null, 2)}
                      </pre>
                    </td>
                  </tr>
                ),
              ])}
            </tbody>
          </table>
        )}
      </div>
      {next && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 14 }}>
          <button className="btn" disabled={a.busy} onClick={() => void load(next)}>
            Load older
          </button>
        </div>
      )}
    </>
  );
}
