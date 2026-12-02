import { useEffect, useMemo, useRef, useState } from 'react';
import { blindNew, finalize, importIssuer, loadTokens, removeTokens, addTokens, unb64u, type IssuerKey } from '../blind.ts';
import { onLink, usd } from '../lib.ts';
import { StatusBadge } from '../ui.tsx';

type Auth = { kind: 'key'; key: string } | { kind: 'anon' } | { kind: 'trial' };
interface ModelInfo {
  id: string;
  kind: string;
  context_window?: number;
  capabilities?: { sealed?: boolean; free_trial?: boolean };
  pricing?: { input_per_1m_usd: string; output_per_1m_usd: string; per_unit_usd: string };
}
interface Receipt {
  call_id?: string;
  held_usd?: string;
  charged_usd?: string;
  status?: string;
  input_tokens?: number;
  output_tokens?: number;
  anon_change?: string[];
}

const KEY_STORE = 'playground.key';

/** Headers for one gateway call; for anonymous credits also prepares change messages (unblinded later). */
async function authHeaders(a: Auth, tokens: number, issuer: IssuerKey | undefined) {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (a.kind === 'key') h.authorization = `Bearer ${a.key}`;
  if (a.kind !== 'anon') return { h, spend: [] as string[], change: [] as Awaited<ReturnType<typeof blindNew>>[] };
  if (!issuer) throw new Error('No anonymous-credit issuer key is published.');
  const wallet = loadTokens().filter((t) => t.keyId === issuer.id);
  if (wallet.length < tokens) throw new Error(`You have ${wallet.length} token(s); this call sends ${tokens}. Get more on the Anonymous credits page.`);
  const spend = wallet.slice(0, tokens).map((t) => t.token);
  const change = await Promise.all(Array.from({ length: tokens }, () => blindNew(issuer)));
  h['x-anon-tokens'] = spend.join(',');
  h['x-anon-change'] = `${issuer.id}:${change.map((c) => btoa(String.fromCharCode(...c.blinded)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')).join(',')}`;
  return { h, spend, change };
}

export function Playground({ trialOnly = false }: { trialOnly?: boolean }) {
  const [auth, setAuth] = useState<Auth>(trialOnly ? { kind: 'trial' } : { kind: 'key', key: sessionStorage.getItem(KEY_STORE) ?? '' });
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [model, setModel] = useState('');
  const [mode, setMode] = useState<'chat' | 'embed' | 'image' | 'preview'>('chat');
  const [prompt, setPrompt] = useState('Explain in two sentences why a hold-then-settle billing model is fair.');
  const [out, setOut] = useState('');
  const [img, setImg] = useState<string>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [issuer, setIssuer] = useState<IssuerKey>();
  const [tokensPerCall, setTokensPerCall] = useState(1);
  const [att, setAtt] = useState<{ routable: boolean; routes: Array<{ provider: string; status: string; reason: string | null; report: { platform: string; measurement: string } | null }> }>();
  const abort = useRef<AbortController | null>(null);
  const outRef = useRef<HTMLDivElement | null>(null);

  // issuer keys (public) for anonymous credits
  useEffect(() => {
    void fetch('/v1/anon/keys')
      .then((r) => (r.ok ? r.json() : undefined))
      .then(async (j?: { data: Array<{ id: string; denomination_usd: string; public_key_spki_b64: string }> }) => {
        const k = j?.data[0];
        if (k) setIssuer(await importIssuer(k.id, k.denomination_usd, k.public_key_spki_b64));
      })
      .catch(() => {});
  }, []);

  // model list for the chosen way of paying
  useEffect(() => {
    setErr(undefined);
    const load = async () => {
      if (auth.kind === 'trial') await fetch('/v1/trial/session', { method: 'POST' });
      if (auth.kind === 'key' && !auth.key) return setModels([]);
      if (auth.kind === 'anon') {
        const s = (await (await fetch('/api/status')).json()) as { models: ModelInfo[] };
        return setModels(s.models);
      }
      const r = await fetch('/v1/models', { headers: auth.kind === 'key' ? { authorization: `Bearer ${auth.key}` } : {} });
      const j = (await r.json()) as { data?: ModelInfo[]; error?: { message: string } };
      if (!r.ok) throw new Error(j.error?.message ?? `models: ${r.status}`);
      setModels(j.data ?? []);
    };
    load().catch((e: Error) => setErr(e.message));
  }, [auth]);

  const usable = useMemo(() => models.filter((m) => (mode === 'chat' || mode === 'preview' ? m.kind === 'chat' : mode === 'embed' ? m.kind === 'embedding' : m.kind === 'image')), [models, mode]);
  useEffect(() => {
    if (!usable.find((m) => m.id === model)) setModel(usable[0]?.id ?? '');
  }, [usable, model]);
  const current = models.find((m) => m.id === model);
  const sealed = Boolean(current?.capabilities?.sealed ?? (current as { sealed?: boolean } | undefined)?.sealed);
  useEffect(() => {
    setAtt(undefined);
    if (sealed && model) void fetch(`/v1/attestation/${encodeURIComponent(model)}`).then(async (r) => r.ok && setAtt(await r.json()));
  }, [sealed, model]);

  const settleAnon = async (spend: string[], change: Awaited<ReturnType<typeof blindNew>>[], status: number, sigs: string[] | undefined) => {
    if (auth.kind !== 'anon' || !issuer) return;
    if (status === 409) removeTokens(spend); // already spent elsewhere
    if (status === 200) {
      removeTokens(spend);
      const fresh = await Promise.all((sigs ?? []).map((s, i) => finalize(issuer, change[i]!, unb64u(s))));
      addTokens(fresh.map((token) => ({ keyId: issuer.id, usd: issuer.denominationUsd, token })));
    }
  };

  const run = async () => {
    setBusy(true);
    setErr(undefined);
    setOut('');
    setImg(undefined);
    setReceipt(undefined);
    const ac = new AbortController();
    abort.current = ac;
    // bring the answer area into view at once, so the reply is seen as it streams in
    requestAnimationFrame(() => outRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    try {
      const { h, spend, change } = await authHeaders(auth, tokensPerCall, issuer);
      if (mode === 'preview') {
        const r = await fetch('/v1/outgoing', { method: 'POST', headers: h, body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 256 }) });
        await settleAnon(spend, change, r.status === 200 ? 400 : r.status, undefined); // previews never spend
        const j = await r.json();
        if (!r.ok) throw new Error(j.error?.message ?? r.statusText);
        setOut(JSON.stringify(j, null, 2));
        return;
      }
      if (mode === 'embed') {
        const r = await fetch('/v1/embeddings', { method: 'POST', headers: h, body: JSON.stringify({ model, input: prompt }) });
        const j = await r.json();
        await settleAnon(spend, change, r.status, r.headers.get('x-anon-change-signatures')?.split(','));
        if (!r.ok) throw new Error(j.error?.message ?? r.statusText);
        const v = j.data[0].embedding as number[];
        setOut(`${v.length} dimensions\n[${v.slice(0, 8).map((x) => x.toFixed(4)).join(', ')}, …]`);
        setReceipt({ call_id: r.headers.get('x-gateway-call-id') ?? undefined, held_usd: r.headers.get('x-gateway-held') ?? undefined, charged_usd: r.headers.get('x-gateway-charged') ?? undefined, input_tokens: j.usage?.prompt_tokens });
        return;
      }
      if (mode === 'image') {
        if (auth.kind === 'anon') throw new Error('Media jobs need an owner to download the result; use a key or the free trial.');
        const r = await fetch('/v1/jobs', { method: 'POST', headers: h, body: JSON.stringify({ model, prompt, n: 1 }) });
        let job = await r.json();
        if (!r.ok) throw new Error(job.error?.message ?? r.statusText);
        setOut(`job ${job.id} · ${job.status}`);
        for (let i = 0; i < 120 && !['succeeded', 'failed', 'canceled'].includes(job.status); i++) {
          await new Promise((res) => setTimeout(res, 500));
          job = await (await fetch(`/v1/jobs/${job.id}`, { headers: h })).json();
          setOut(`job ${job.id} · ${job.status} · ${job.progress ?? 0}%`);
        }
        if (job.status !== 'succeeded') throw new Error(`job ${job.status}${job.error ? `: ${job.error.message ?? job.error}` : ''}`);
        const c = await fetch(`/v1/jobs/${job.id}/content`, { headers: h });
        if (!c.ok) throw new Error(`download failed (${c.status})`);
        const blob = await c.blob();
        setImg(URL.createObjectURL(blob));
        setOut(`job ${job.id} · succeeded · ${blob.size} bytes · downloaded once (the encrypted object is now deleted)`);
        setReceipt({ call_id: job.call_id, held_usd: job.held_usd, charged_usd: job.charged_usd, status: job.status });
        return;
      }
      // chat, streamed
      const r = await fetch('/v1/chat/completions', { method: 'POST', headers: h, signal: ac.signal, body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, max_tokens: 512, messages: [{ role: 'user', content: prompt }] }) });
      if (!r.ok) {
        await settleAnon(spend, change, r.status, undefined);
        const j = await r.json();
        throw new Error(j.error?.message ?? r.statusText);
      }
      const reader = r.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let text = '';
      let rc: Receipt | undefined;
      let finish: string | undefined;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (ev.startsWith(': receipt ')) rc = JSON.parse(ev.slice(10)) as Receipt;
          else if (ev.startsWith('data: ') && ev !== 'data: [DONE]') {
            const j = JSON.parse(ev.slice(6));
            if (j.error) throw new Error(j.error.message);
            text += j.choices?.[0]?.delta?.content ?? '';
            finish = j.choices?.[0]?.finish_reason ?? finish;
            setOut(text);
          }
        }
      }
      if (!text.trim()) setErr(`The model finished without any text${finish ? ` (finish reason: ${finish})` : ''}. Try again or pick another model.`);
      setReceipt(rc);
      await settleAnon(spend, change, rc ? 200 : 500, rc?.anon_change);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setErr((e as Error).message);
    } finally {
      setBusy(false);
      abort.current = null;
    }
  };

  const anonCount = loadTokens().length;
  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {!trialOnly && (
        <div className="card" style={{ display: 'grid', gap: 12 }}>
          <span className="label">Pay with</span>
          <div className="row">
            <div className="segmented">
              <button className={auth.kind === 'key' ? 'on' : ''} onClick={() => setAuth({ kind: 'key', key: sessionStorage.getItem(KEY_STORE) ?? '' })}>
                API key
              </button>
              <button className={auth.kind === 'anon' ? 'on' : ''} onClick={() => setAuth({ kind: 'anon' })}>
                anonymous credits ({anonCount})
              </button>
              <button className={auth.kind === 'trial' ? 'on' : ''} onClick={() => setAuth({ kind: 'trial' })}>
                free trial
              </button>
            </div>
            {auth.kind === 'key' && (
              <input
                className="input mono"
                type="password"
                placeholder="gw_live_… (paste a key; kept in this tab only)"
                value={auth.key}
                onChange={(e) => {
                  sessionStorage.setItem(KEY_STORE, e.target.value.trim());
                  setAuth({ kind: 'key', key: e.target.value.trim() });
                }}
                style={{ flex: 1, minWidth: 260 }}
              />
            )}
            {auth.kind === 'anon' && (
              <span className="row" style={{ gap: 8 }}>
                <span className="muted" style={{ fontSize: 13 }}>tokens per call</span>
                <input className="input mono" type="number" min={1} max={20} value={tokensPerCall} onChange={(e) => setTokensPerCall(Math.max(1, Math.min(20, Number(e.target.value) || 1)))} style={{ width: 80 }} />
                <span className="dim" style={{ fontSize: 12 }}>{issuer ? `${usd(issuer.denominationUsd)} each · change comes back as new tokens` : 'no issuer key'}</span>
              </span>
            )}
          </div>
          {auth.kind === 'anon' && !anonCount && (
            <div className="notice">
              No tokens in this browser yet. <a href="/console/anon" onClick={onLink} style={{ textDecoration: 'underline' }}>Get anonymous credits</a> first.
            </div>
          )}
        </div>
      )}
      <div className="card" style={{ display: 'grid', gap: 12 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div className="segmented">
            {(['chat', 'embed', 'image', 'preview'] as const).filter((m) => !trialOnly || m !== 'embed').map((m) => (
              <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>
                {m === 'preview' ? 'outgoing preview' : m === 'embed' ? 'embeddings' : m}
              </button>
            ))}
          </div>
          <select className="select mono" value={model} onChange={(e) => setModel(e.target.value)} style={{ width: 'auto', minWidth: 220 }}>
            {usable.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
                {m.capabilities?.sealed || (m as { sealed?: boolean }).sealed ? ' · sealed' : ''}
              </option>
            ))}
            {!usable.length && <option value="">no model for this mode</option>}
          </select>
        </div>
        {current?.pricing && (
          <span className="dim mono" style={{ fontSize: 12 }}>
            {current.kind === 'image' ? `${usd(current.pricing.per_unit_usd)} per image` : `${usd(current.pricing.input_per_1m_usd)} in · ${usd(current.pricing.output_per_1m_usd)} out · per 1M tokens`}
            {current.context_window ? ` · ${current.context_window.toLocaleString()} ctx` : ''}
          </span>
        )}
        <textarea className="input" rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} style={{ resize: 'vertical', fontFamily: 'var(--body)' }} />
        <div className="row">
          <button className="btn primary" onClick={() => void run()} disabled={busy || !model || (auth.kind === 'key' && !auth.key)}>
            {busy ? 'Running…' : mode === 'preview' ? 'Show the upstream request' : 'Run'}
          </button>
          {busy && mode === 'chat' && (
            <button className="btn" onClick={() => abort.current?.abort()}>
              Stop (you pay only for delivered tokens)
            </button>
          )}
          {mode === 'preview' && <span className="muted" style={{ fontSize: 13 }}>Nothing is sent upstream and nothing is charged.</span>}
        </div>
        {sealed && att && (
          <div className={`notice ${att.routable ? 'ok' : 'bad'}`}>
            {att.routable ? 'Sealed model: routed only to an attested TEE host. ' : 'Sealed model: no host has a valid attestation right now, so calls are refused. '}
            {att.routes.map((r) => (
              <span key={r.provider} className="mono" style={{ fontSize: 12 }}>
                {r.provider} {r.status}
                {r.report ? ` · ${r.report.platform} · ${r.report.measurement.slice(0, 12)}…` : ''}
                {r.reason ? ` · ${r.reason}` : ''}{' '}
              </span>
            ))}
          </div>
        )}
        <div ref={outRef} aria-live="polite" aria-label="Model answer" style={{ display: 'grid', gap: 10 }}>
          {err && <div className="notice bad">{err}</div>}
          {busy && !out && !img && mode !== 'preview' && <div className="muted" style={{ fontSize: 13 }}>Waiting for the first token…</div>}
          {img && <img src={img} alt="Generated result" style={{ maxWidth: 320, borderRadius: 10, border: '1px solid var(--line-2)', imageRendering: 'pixelated' }} />}
          {out && (
            <pre className="mono answer" style={{ margin: 0, padding: 14, borderRadius: 10, background: 'var(--bg-2)', border: '1px solid var(--line)', whiteSpace: 'pre-wrap', fontSize: 13, maxHeight: 420, overflow: 'auto' }}>
              {out}
            </pre>
          )}
        </div>
        {receipt && (
          <div className="receipt" style={{ maxWidth: 'none' }}>
            <div className="r">
              <span>RECEIPT</span>
              <b>{receipt.status ? <StatusBadge s={receipt.status} /> : null}</b>
            </div>
            {receipt.call_id && (
              <div className="r">
                <span>CALL</span>
                <b>{receipt.call_id}</b>
              </div>
            )}
            <div className="r">
              <span>HELD</span>
              <b>{usd(receipt.held_usd)}</b>
            </div>
            <div className="r">
              <span>CHARGED</span>
              <b>{usd(receipt.charged_usd)}</b>
            </div>
            {receipt.input_tokens !== undefined && (
              <div className="r">
                <span>TOKENS</span>
                <b>
                  {receipt.input_tokens} in · {receipt.output_tokens ?? 0} out
                </b>
              </div>
            )}
            {receipt.anon_change && (
              <div className="r">
                <span>CHANGE</span>
                <b>{receipt.anon_change.length} new token(s)</b>
              </div>
            )}
            {receipt.call_id && auth.kind === 'key' && (
              <div className="r">
                <span>PROOF</span>
                <a href={`/console/receipts?call=${receipt.call_id}`} onClick={onLink} style={{ textDecoration: 'underline' }}>
                  billing proof →
                </a>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
