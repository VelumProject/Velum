import '@fontsource/inter-tight/300.css';
import '@fontsource/inter-tight/400.css';
import '@fontsource/instrument-sans/400.css';
import '@fontsource/instrument-sans/500.css';
import '@fontsource/instrument-serif/400.css';
import '@fontsource/space-mono/400.css';
import './styles.css';
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BRAND, onLink, tokenExplorerLink, useApi, usePath, X_URL, type TokenInfo } from './lib.ts';
import { Admin } from './pages/admin.tsx';
import { Console } from './pages/console.tsx';
import { Landing, type Status } from './pages/landing.tsx';
import { StatusPage } from './pages/status.tsx';
import { Logo, Nav } from './ui.tsx';

function LiveChip() {
  const { data } = useApi<Status>('/api/status');
  const ok = data ? data.services.every((s) => s.healthy) : undefined;
  return (
    <a className="chip" href="/status" onClick={onLink} title="Live service status">
      <span className={`dot ${ok === undefined ? 'idle' : ok ? '' : 'bad'}`} />
      <span className="chip-text">{ok === undefined ? 'status' : ok ? 'all systems normal' : 'degraded'}</span>
    </a>
  );
}

/** X (formerly Twitter) mark, monochrome, for the link to the project's X account. */
function XMark() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
      <path d="M18.9 2H22l-6.8 7.8L23 22h-6.2l-4.9-6.4L6.3 22H3.2l7.3-8.3L1 2h6.3l4.4 5.8L18.9 2Zm-1.1 18.2h1.7L6.3 3.7H4.5l13.3 16.5Z" />
    </svg>
  );
}

function App() {
  const path = usePath();
  useEffect(() => {
    document.title = path.startsWith('/console') ? `Console · ${BRAND}` : path.startsWith('/admin') ? `Admin · ${BRAND}` : path === '/status' ? `Status · ${BRAND}` : `${BRAND} — private, pay-per-use AI`;
    if (path === '/' && location.hash) document.querySelector(location.hash)?.scrollIntoView();
  }, [path]);
  const inConsole = path.startsWith('/console') || path.startsWith('/admin');
  const token = useApi<{ token: TokenInfo | null }>('/api/token').data?.token ?? null;
  return (
    <>
      <Nav
        right={
          <>
            <a className="icon-link" href={X_URL} target="_blank" rel="noopener noreferrer" aria-label={`${BRAND} on X`} title={`${BRAND} on X`}>
              <XMark />
            </a>
            <LiveChip />
            {!inConsole && (
              <>
                <a className="btn sm hide-sm" href="/#try" onClick={onLink}>
                  Try free
                </a>
                <a className="btn primary sm" href="/console" onClick={onLink}>
                  Open console
                </a>
              </>
            )}
          </>
        }
      />
      {path.startsWith('/admin') ? <Admin /> : inConsole ? <Console /> : path === '/status' ? <StatusPage /> : <Landing />}
      <footer className="foot">
        <div className="wrap">
          <span className="row" style={{ gap: 10 }}>
            <span style={{ width: 18, height: 18, color: 'var(--white)', display: 'inline-flex' }}>
              <Logo />
            </span>
            {BRAND}
            {token && (
              <a className="mono dim" style={{ fontSize: 12.5 }} href={tokenExplorerLink(token) ?? '/#stake'} onClick={tokenExplorerLink(token) ? undefined : onLink} {...(tokenExplorerLink(token) ? { target: '_blank', rel: 'noopener noreferrer' } : {})} title={token.address}>
                CA {token.address.slice(0, 6)}…{token.address.slice(-4)}
              </a>
            )}
          </span>
          <span className="row" style={{ gap: 22 }}>
            <a href="/status" onClick={onLink}>
              Status
            </a>
            <a href="/docs/">Docs</a>
            <a href="/api/openapi.json">API spec</a>
            <a href={X_URL} target="_blank" rel="noopener noreferrer">
              X · @{X_URL.split('/').pop()}
            </a>
            <a href="/console" onClick={onLink}>
              Console
            </a>
            <a href="/admin" onClick={onLink}>
              Admin
            </a>
          </span>
        </div>
      </footer>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
