import { pct, short, useApi, when } from '../lib.ts';
import { Copy } from '../ui.tsx';
import type { Status } from './landing.tsx';

export function StatusPage() {
  const { data: s, error, reload } = useApi<Status>('/api/status');
  const paused = Object.entries(s?.pause_switches ?? {}).filter(([, v]) => v.paused);
  return (
    <div className="wrap" style={{ padding: '120px 0 80px', display: 'grid', gap: 28 }}>
      <div className="page-head">
        <div>
          <div className="label">Public status</div>
          <h1 className="h2" style={{ marginTop: 12 }}>
            {!s ? 'Checking…' : s.services.every((x) => x.healthy) && !paused.length ? 'All systems normal.' : 'Partially degraded.'}
          </h1>
        </div>
        <button className="btn sm" onClick={reload}>
          Refresh
        </button>
      </div>
      {error && <div className="notice bad">Status is unavailable: {error.message}</div>}
      {paused.map(([k, v]) => (
        <div className="notice bad" key={k}>
          <b>{k.replace('_', ' ')}</b> is paused by the operator{v.reason ? `: ${v.reason}` : ''}.
        </div>
      ))}
      {s && (
        <>
          <div className="kpis">
            <div className="card kpi">
              <span className="label">Build</span>
              <span className="num">{s.build.git_sha}</span>
              <span className="muted mono" style={{ fontSize: 12 }}>
                {s.build.image_digest ? short(s.build.image_digest, 10) : 'image digest not published (dev)'}
              </span>
            </div>
            <div className="card kpi">
              <span className="label">Prompts &amp; completions stored</span>
              <span className="big">{s.retention.prompts_and_completions_stored ? 'Yes' : 'None'}</span>
            </div>
            <div className="card kpi">
              <span className="label">Retention within policy</span>
              <span className={`big ${s.retention.all_within_policy ? 'ok' : 'bad'}`}>{s.retention.all_within_policy ? 'Yes' : 'No'}</span>
              <span className="muted" style={{ fontSize: 13 }}>
                Last purge: {s.retention.last_purge ? when(s.retention.last_purge.at) : 'not yet'}
              </span>
            </div>
          </div>

          <div className="card" style={{ padding: 0 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Service</th>
                  <th>Instances</th>
                  <th>Runs published build</th>
                  <th className="r">Last seen</th>
                </tr>
              </thead>
              <tbody>
                {s.services.map((x) => (
                  <tr key={x.service}>
                    <td>
                      <span className="row">
                        <span className={`dot ${x.healthy ? '' : 'bad'}`} />
                        {x.service}
                      </span>
                    </td>
                    <td className="num">
                      {x.instances_healthy}/{x.instances}
                    </td>
                    <td>{x.matches_build ? <span className="badge ok">yes</span> : <span className="badge bad">no</span>}</td>
                    <td className="r num">{x.last_seen_seconds_ago}s ago</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card" style={{ padding: 0 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Data</th>
                  <th>Kept for</th>
                  <th>Rows</th>
                  <th>Oldest</th>
                  <th className="r">Within policy</th>
                </tr>
              </thead>
              <tbody>
                {s.retention.tables.map((t) => (
                  <tr key={t.table}>
                    <td>{t.table.replaceAll('_', ' ')}</td>
                    <td className="num">{t.retention_days}d</td>
                    <td className="num">{t.rows}</td>
                    <td className="num">{t.oldest_age_days === null ? '—' : `${t.oldest_age_days}d`}</td>
                    <td className="r">{t.within_policy ? <span className="badge ok">yes</span> : <span className="badge bad">no</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card" style={{ padding: 0 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Kind</th>
                  <th>Available</th>
                  <th className="r">Success · 1h</th>
                </tr>
              </thead>
              <tbody>
                {s.providers.map((p) => (
                  <tr key={p.id}>
                    <td className="mono">{p.id}</td>
                    <td className="muted">{p.kind}</td>
                    <td>{p.available ? <span className="badge ok">yes</span> : <span className="badge">no</span>}</td>
                    <td className="r num">{pct(p.success_rate_1h)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {s.contracts.map((c) => (
            <div className="card" key={c.chain_id} style={{ display: 'grid', gap: 12 }}>
              <span className="label">
                Contracts · {c.name} ({c.chain_id})
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 10 }}>
                {Object.entries(c.addresses).map(([k, v]) => (
                  <Copy key={k} label={k} value={String(v)} />
                ))}
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
