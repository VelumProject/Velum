import '@fontsource/inter-tight/300.css';
import '@fontsource/inter-tight/400.css';
import '@fontsource/instrument-sans/400.css';
import '@fontsource/instrument-sans/500.css';
import '@fontsource/instrument-serif/400.css';
import '@fontsource/space-mono/400.css';
import './styles.css';
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BRAND, GITHUB_URL, onLink, tokenExplorerLink, useApi, usePath, X_URL, type TokenInfo } from './lib.ts';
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

/** GitHub mark, monochrome, for the link to the public source repository. */
function GitHubMark() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.68-1.28-1.68-1.04-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56C20.21 21.38 23.5 17.08 23.5 12 23.5 5.65 18.35.5 12 .5Z" />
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
            <a className="icon-link" href={GITHUB_URL} target="_blank" rel="noopener noreferrer" aria-label={`${BRAND} source code on GitHub`} title={`${BRAND} on GitHub`}>
              <GitHubMark />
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
            <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer">
              GitHub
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
