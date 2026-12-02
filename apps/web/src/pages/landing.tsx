import { useEffect, useState } from 'react';
import { BRAND, onLink, pct, TICKER, tokenExplorerLink, useApi, type TokenInfo } from '../lib.ts';
import { Copy, Dither, Faq } from '../ui.tsx';
import { Playground } from './playground.tsx';

/** Fade sections in as they scroll into view (respects reduced motion via CSS). */
function useReveal() {
  useEffect(() => {
    const io = new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && (e.target.classList.add('in'), io.unobserve(e.target))), { rootMargin: '0px 0px -8% 0px' });
    document.querySelectorAll('.reveal:not(.in), .section .grid3, .section .grid4').forEach((el) => io.observe(el));
    return () => io.disconnect();
  });
}

export interface Status {
  build: { git_sha: string; image_digest: string | null };
  contracts: Array<{ chain_id: number; name: string; addresses: Record<string, string> }>;
  services: Array<{ service: string; healthy: boolean; instances: number; instances_healthy: number; matches_build: boolean; last_seen_seconds_ago: number }>;
  models: Array<{ id: string; kind: string; sealed: boolean; calls_24h: string; success_rate_24h: number | null }>;
  providers: Array<{ id: string; kind: string; available: boolean; success_rate_1h: number | null }>;
  retention: { prompts_and_completions_stored: boolean; all_within_policy: boolean; tables: Array<{ table: string; retention_days: number; rows: number; oldest_age_days: number | null; within_policy: boolean }>; last_purge: { at: string; ok: boolean } | null };
  pause_switches?: Record<string, { paused: boolean; reason: string | null }>;
}

const faq = (onchain: boolean): Array<[string, string]> => [
  ['Do you store my prompts?', 'No. Requests live in memory while they are being answered. Generated media is encrypted, handed to you once, then deleted. The status page shows what is kept and for how long.'],
  ['What do the model providers see?', 'A request from us, under our pooled key, built from an allow-list of fields. Your IP, cookies, user agent and account never leave. Use the outgoing preview to see the exact request before it is sent.'],
  ['How am I charged?', 'Each call reserves its worst-case cost, then settles what was actually used and releases the rest in the same step. If the upstream fails before answering, the call is free.'],
  ['How do I pay?', `Deposit a stablecoin to your personal deposit address on any supported chain. It is credited after confirmations. Paying with ${TICKER} is also accepted, at a small discount to its time-weighted price.`],
  [`What does staking ${TICKER} do?`, `${onchain ? '' : 'Staking opens when the Elysium contracts go live (they are not deployed yet). From then on: '}Every hour, part of the platform revenue goes to stakers, split by time-weighted stake, so staking for one minute earns one minute. Rewards are platform credit, claimable on chain.`],
  ['Can I check any of this?', `Yes. Every call has a receipt, and the running build, retention and service health are public. ${onchain ? 'Each day the receipts are committed to a contract, so you can prove yours was counted exactly as billed.' : 'Committing the receipts on chain each day starts when the Elysium contracts go live; the status page lists them once they are.'}`],
];

/** Hero badge shown once an owner has set the token CA in /admin: live marker, full address, copy, explorer, buy. */
function LiveCa({ token }: { token: TokenInfo }) {
  const [copied, setCopied] = useState(false);
  const explorer = tokenExplorerLink(token);
  return (
    <div className="live-ca">
      <span className="live-dot" aria-hidden="true" />
      <span className="k">
        ${TICKER} live · {token.chain_name}
      </span>
      <code title={token.address}>{token.address}</code>
      <button
        className="btn sm ghost"
        onClick={() => {
          void navigator.clipboard.writeText(token.address);
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        }}
      >
        {copied ? 'copied' : 'copy CA'}
      </button>
      {explorer && (
        <a className="btn sm ghost" href={explorer} target="_blank" rel="noopener noreferrer">
          explorer
        </a>
      )}
      {token.dex_url && (
        <a className="btn sm primary" href={token.dex_url} target="_blank" rel="noopener noreferrer">
          buy
        </a>
      )}
    </div>
  );
}

export function Landing() {
  const { data: s } = useApi<Status>('/api/status');
  const token = useApi<{ token: TokenInfo | null }>('/api/token').data?.token ?? null;
  const chat = s?.models.filter((m) => m.kind === 'chat') ?? [];
  const rates = (s?.models ?? []).map((m) => m.success_rate_24h).filter((x): x is number => x !== null);
  const avg = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
  const callsRetention = s?.retention.tables.find((t) => t.table === 'calls');
  // on-chain claims are only made once the status page lists deployed contracts
  const onchain = !!s?.contracts.length;
  useReveal();
  const paused = Object.entries(s?.pause_switches ?? {}).filter(([, v]) => v.paused);

  return (
    <>
      {paused.length > 0 && (
        <div className="pausebar">
          <div className="wrap">
            <b>Paused:</b> {paused.map(([k, v]) => `${k.replace(/_/g, ' ')}${v.reason ? ` (${v.reason})` : ''}`).join(' · ')}
          </div>
        </div>
      )}
      <section className="hero">
        <Dither />
        <div className="inner wrap">
          {token && <LiveCa token={token} />}
          <h1 className="h1">
            <span className="a1">Ask</span> any model.
            <br />
            Leave <span className="a2">no trace</span> of you.
          </h1>
          <p className="lead">Chat, embeddings and images, paid per call from one stablecoin balance. {BRAND} strips who you are before a request leaves, and keeps no copy of what you asked.</p>
          <div className="endpoint">
            <span className="k">base url</span>
            <code>{location.origin}/v1</code>
            <button className="btn sm ghost" onClick={() => void navigator.clipboard.writeText(`${location.origin}/v1`)}>
              copy
            </button>
          </div>
          <div className="hero-play" id="try">
            <Playground trialOnly />
            <div className="receives">
              <span className="label">the model receives</span>
              <span className="keep">your prompt and settings</span>
              <span className="gone">
                wallet <i /> ip <i /> device <i /> account <i />
              </span>
            </div>
          </div>
        </div>
      </section>

      <section className="stats">
        <div className="wrap">
          <Stat k="Models live" v={s ? String(s.models.length) : '—'} note={`${chat.length} chat · ${(s?.models.length ?? 0) - chat.length} other`} />
          <Stat k="Prompts kept" v={s ? (s.retention.prompts_and_completions_stored ? '?' : '0') : '—'} note="held in memory only while answering" />
          <Stat k="Signatures to sign in" v="1" note="no email · no password · no KYC" />
          <Stat k="Days of call logs" v={callsRetention ? String(callsRetention.retention_days) : '—'} note={`success 24h ${pct(avg)} · build ${s ? s.build.git_sha.slice(0, 7) : '—'}`} />
        </div>
      </section>

      <section className="section" id="how">
        <div className="wrap">
          <div className="section-head">
            <div>
              <div className="label">How it works</div>
              <h2 className="h2" style={{ marginTop: 14 }}>
                Every call, <span className="a1">three steps</span>.
                <br />
                Each one <span className="a2">on the record</span>.
              </h2>
            </div>
            <p className="lead">Before anything is sent, the worst case is reserved. The request leaves without you in it. Then you pay for what was used and the rest goes back, with a receipt{onchain ? ' that is committed on chain every day' : '. Daily on-chain commitment of receipts starts when the Elysium contracts go live'}.</p>
          </div>
          <div className="grid3">
            <div className="step">
              <div className="viz">
                <div style={{ width: '100%', maxWidth: 280, display: 'grid', gap: 12 }}>
                  <div className="label">Hold vs. charge · one call</div>
                  {[
                    ['WORST', 100, '$0.0412'],
                    ['USED', 37, '$0.0153'],
                    ['BACK', 63, '$0.0259'],
                  ].map(([k, w, v]) => (
                    <div className="check-row" key={String(k)}>
                      <span>{k}</span>
                      <span className="bar">
                        <i style={{ width: `${w}%`, background: k === 'BACK' ? 'var(--muted)' : undefined }} />
                      </span>
                      <span className="num" style={{ fontSize: 11 }}>
                        {v}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
              <div className="step-text">
                <span className="label">01 · Reserve</span>
                <h3 className="h3">The worst case is held first</h3>
                <p className="muted" style={{ margin: 0 }}>
                  A real tokenizer per model family sizes the largest possible bill and holds it, together with your key's spend cap, in one transaction. No overdraft, even under load.
                </p>
              </div>
            </div>
            <div className="step">
              <div className="viz">
                <div className="receipt" style={{ maxWidth: 260 }}>
                  <div className="label">Outgoing request</div>
                  {['client ip', 'user-agent', 'cookie', 'your account'].map((h) => (
                    <div className="r" key={h}>
                      <span className="strike">{h}</span>
                      <b className="bad">removed</b>
                    </div>
                  ))}
                  <div className="r">
                    <span>auth</span>
                    <b>pooled key</b>
                  </div>
                  <div className="r">
                    <span>body</span>
                    <b>allow-listed</b>
                  </div>
                </div>
              </div>
              <div className="step-text">
                <span className="label">02 · Route</span>
                <h3 className="h3">Your identity stays behind</h3>
                <p className="muted" style={{ margin: 0 }}>
                  We build the upstream request from scratch with a pooled key, pick the healthiest provider and retry elsewhere if one fails before answering. You can preview the exact request first.
                </p>
              </div>
            </div>
            <div className="step">
              <div className="viz">
                <div className="receipt">
                  <div className="r">
                    <span>{BRAND}</span>
                    <span>receipt</span>
                  </div>
                  <div className="r">
                    <span>MODEL</span>
                    <b>{chat[0]?.id ?? 'chat-model'}</b>
                  </div>
                  <div className="r">
                    <span>TOKENS</span>
                    <b>412 in · 188 out</b>
                  </div>
                  <div className="r">
                    <span>HELD</span>
                    <b>$0.0412</b>
                  </div>
                  <div className="r">
                    <span>CHARGED</span>
                    <b>$0.0153</b>
                  </div>
                  <div className="r">
                    <span>ON CHAIN</span>
                    {onchain ? <b className="ok">daily root ✓</b> : <b className="dim">at contract launch</b>}
                  </div>
                </div>
              </div>
              <div className="step-text">
                <span className="label">03 · Settle</span>
                <h3 className="h3">You pay what you used. The receipt is kept.</h3>
                <p className="muted" style={{ margin: 0 }}>
                  The actual cost is charged and the rest released in the same step. A dropped stream bills only the tokens that reached you, and a failed upstream bills nothing.
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="section" id="code">
        <div className="wrap">
          <div className="section-head">
            <h2 className="h2">
              Same client.
              <br />
              <span className="a1">Different base URL</span>.
            </h2>
            <p className="lead">The wire format is OpenAI-compatible, so existing SDKs work unchanged. Streaming, tools, embeddings and image jobs are all supported.</p>
          </div>
          <CodeTabs />
        </div>
      </section>

      <section className="section" id="privacy">
        <div className="wrap">
          <div className="section-head">
            <h2 className="h2">
              Privacy you can <span className="a1">check</span>,
              <br />
              not just <span className="a2">read about</span>.
            </h2>
            <p className="lead">Each claim on this page maps to something public you can look at yourself.</p>
          </div>
          <div className="grid4">
            {[
              ['Outgoing preview', 'POST /v1/outgoing returns the exact upstream request, after redaction, without sending it or charging you.'],
              ['Public build', `The status page shows the running build${s ? ` (${s.build.git_sha.slice(0, 7)})` : ''}. Images are built reproducibly and pinned by digest.`],
              ['Visible retention', `Call metadata is deleted after ${callsRetention?.retention_days ?? 30} days. The oldest row and the last purge run are published.`],
              onchain
                ? ['Billing on chain', 'Each day, a Merkle root of every settled call is committed. Your receipt proof verifies against the contract.']
                : ['Billing on chain · at launch', 'Not live yet. When the Elysium contracts are deployed, a Merkle root of every settled call is committed daily and the status page lists the contract.'],
            ].map(([t, d]) => (
              <div className="card" key={t} style={{ display: 'grid', gap: 10 }}>
                <span className="label">{t}</span>
                <p className="muted" style={{ margin: 0, fontSize: 15 }}>
                  {d}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section" id="models">
        <div className="wrap">
          <div className="section-head">
            <h2 className="h2">Models, live.</h2>
            <p className="lead">Success rates over the last 24 hours. Volumes are shown in ranges, so nobody can watch a quiet model.</p>
          </div>
          <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Kind</th>
                  <th>Calls · 24h</th>
                  <th className="r">Success · 24h</th>
                </tr>
              </thead>
              <tbody>
                {(s?.models ?? []).map((m) => (
                  <tr key={m.id}>
                    <td className="mono" style={{ color: 'var(--white)' }}>
                      {m.id} {m.sealed && <span className="badge ok">sealed · TEE</span>}
                    </td>
                    <td className="muted">{m.kind}</td>
                    <td className="num">{m.calls_24h}</td>
                    <td className="r num">{pct(m.success_rate_24h)}</td>
                  </tr>
                ))}
                {!s && (
                  <tr>
                    <td colSpan={4} className="muted">
                      Loading…
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="section" id="stake">
        <div className="wrap">
          <div className="section-head">
            <h2 className="h2">
              Stake <span className="a1">${TICKER}</span>.
              <br />
              Earn credit <span className="a2">by the hour</span>.
            </h2>
            <p className="lead">Part of each hour's revenue goes to stakers, by time-weighted stake. Longer locks weigh more. Part of revenue also buys back {TICKER} and burns it on chain.{onchain ? '' : ' Staking opens when the contracts go live on Elysium.'}</p>
          </div>
          {token && (
            <div className="card" style={{ display: 'grid', gap: 12, marginBottom: 14 }}>
              <span className="label sq">
                ${TICKER} contract · {token.chain_name}
              </span>
              <Copy value={token.address} />
              <div className="row" style={{ gap: 10 }}>
                {tokenExplorerLink(token) && (
                  <a className="btn sm" href={tokenExplorerLink(token)} target="_blank" rel="noopener noreferrer">
                    View on explorer
                  </a>
                )}
                {token.dex_url && (
                  <a className="btn sm primary" href={token.dex_url} target="_blank" rel="noopener noreferrer">
                    Buy ${TICKER}
                  </a>
                )}
              </div>
            </div>
          )}
          <div className="grid4">
            {[
              ['Flexible', '×1.00'],
              ['30-day lock', '×1.25'],
              ['90-day lock', '×1.50'],
              ['180-day lock', '×2.00'],
            ].map(([k, v]) => (
              <div className="card" key={k} style={{ display: 'grid', gap: 14 }}>
                <span className="label">{k}</span>
                <span style={{ font: '400 40px/1 var(--head)', letterSpacing: '-0.04em', color: 'var(--white)' }}>{v}</span>
                <span className="muted" style={{ fontSize: 14 }}>
                  weight per staked {TICKER}
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section">
        <div className="wrap faq">
          <div>
            <h2 className="h2">
              Plain questions.
              <br />
              Straight answers.
            </h2>
            <p className="muted" style={{ marginTop: 18 }}>
              Want the details? Open the{' '}
              <a href="/status" onClick={onLink} style={{ textDecoration: 'underline' }}>
                status page
              </a>
              .
            </p>
          </div>
          <Faq items={faq(onchain)} />
        </div>
      </section>

      <section className="section" style={{ textAlign: 'center' }}>
        <div className="wrap" style={{ display: 'grid', justifyItems: 'center', gap: 22 }}>
          <h2 className="h2">Point your OpenAI client here.</h2>
          <div style={{ width: 'min(560px, 100%)' }}>
            <Copy value={`${location.origin}/v1`} label="BASE URL" />
          </div>
          <a className="btn primary" href="/console" onClick={onLink}>
            Get an API key
          </a>
        </div>
      </section>
    </>
  );
}

function CodeTabs() {
  const base = `${location.origin}/v1`;
  const samples: Record<string, string> = {
    curl: `curl ${base}/chat/completions \\
  -H "Authorization: Bearer $API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"<model-id>","stream":true,
       "messages":[{"role":"user","content":"Hello"}]}'`,
    python: `from openai import OpenAI

client = OpenAI(base_url="${base}", api_key=API_KEY)
stream = client.chat.completions.create(
    model="<model-id>",
    messages=[{"role": "user", "content": "Hello"}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="")`,
    node: `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${base}", apiKey: process.env.API_KEY });
const r = await client.chat.completions.create({
  model: "<model-id>",
  messages: [{ role: "user", content: "Hello" }],
});
console.log(r.choices[0].message.content);`,
    preview: `# See the exact upstream request first. Nothing is sent, nothing is charged.
curl ${base}/outgoing \\
  -H "Authorization: Bearer $API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"<model-id>","messages":[{"role":"user","content":"Hello"}]}'`,
  };
  const [tab, setTab] = useState('curl');
  return (
    <div className="card codecard reveal" style={{ padding: 0 }}>
      <div className="codetabs">
        {Object.keys(samples).map((k) => (
          <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
            {k}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <button onClick={() => void navigator.clipboard.writeText(samples[tab]!)}>copy</button>
      </div>
      <pre className="code" style={{ margin: 0, border: 0, borderRadius: 0, background: 'transparent' }}>
        {samples[tab]}
      </pre>
    </div>
  );
}

function Stat({ k, v, note }: { k: string; v: string; note: string }) {
  return (
    <div className="stat">
      <span className="label sq">{k}</span>
      <span className="big-serif">{v}</span>
      <span className="muted" style={{ fontSize: 13.5 }}>
        {note}
      </span>
    </div>
  );
}
