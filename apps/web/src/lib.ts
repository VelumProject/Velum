import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

// ---------------------------------------------------------------- brand (one place to rename the product)
export const BRAND = (import.meta.env.VITE_BRAND_NAME as string | undefined) || 'Velum';
export const TICKER = (import.meta.env.VITE_BRAND_TICKER as string | undefined) || 'VELUM';
/** Token listing info set by an owner in /admin → Token / CA (public: GET /api/token). */
export interface TokenInfo {
  address: string;
  chain_id: number;
  chain_name: string;
  explorer_url?: string;
  dex_url?: string;
}
export const tokenExplorerLink = (t: TokenInfo) => (t.explorer_url ? `${t.explorer_url.replace(/\/$/, '')}/token/${t.address}` : undefined);

/** official X (Twitter) account, shown in the top bar and footer */
export const X_URL = (import.meta.env.VITE_X_URL as string | undefined) || 'https://x.com/runvelum';
/** public source code repository, shown next to the X link */
export const GITHUB_URL = (import.meta.env.VITE_GITHUB_URL as string | undefined) || 'https://github.com/VelumProject/Velum';

// ---------------------------------------------------------------- API client (same origin, cookie session)
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const r = await fetch(path, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    headers: init.body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await r.text();
  const json = text ? (JSON.parse(text) as unknown) : undefined;
  if (!r.ok) {
    const e = (json as { error?: { message?: string; code?: string } } | undefined)?.error;
    throw new ApiError(r.status, e?.message ?? `Request failed (${r.status})`, e?.code ?? null);
  }
  return json as T;
}

/** Fetch-on-mount with manual reload. `path === null` skips. */
export function useApi<T>(path: string | null) {
  const [state, setState] = useState<{ data?: T; error?: ApiError; loading: boolean }>({ loading: path !== null });
  const [n, setN] = useState(0);
  useEffect(() => {
    if (path === null) return;
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    api<T>(path)
      .then((data) => live && setState({ data, loading: false }))
      .catch((error: ApiError) => live && setState({ error, loading: false }));
    return () => {
      live = false;
    };
  }, [path, n]);
  return { ...state, reload: useCallback(() => setN((x) => x + 1), []) };
}

// ---------------------------------------------------------------- tiny router (history API)
const listeners = new Set<() => void>();
window.addEventListener('popstate', () => listeners.forEach((l) => l()));
export function navigate(to: string): void {
  const hash = to.split('#')[1];
  if (to !== location.pathname + location.search + location.hash) history.pushState(null, '', to);
  listeners.forEach((l) => l());
  // anchors on the landing page scroll after the (possible) page switch has rendered
  if (hash) setTimeout(() => document.getElementById(hash)?.scrollIntoView({ behavior: 'smooth' }), 30);
  else window.scrollTo({ top: 0 });
}
export function usePath(): string {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => location.pathname,
  );
}
/** Same-app links without a full reload. */
export function onLink(e: React.MouseEvent<HTMLAnchorElement>): void {
  const href = e.currentTarget.getAttribute('href');
  if (!href || href.startsWith('http') || href.startsWith('/api/') || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(href);
}

// ---------------------------------------------------------------- formatting (money arrives as decimal strings)
/** "12.340000" -> "$12.34" (keeps sub-cent precision when it matters). */
export function usd(s: string | null | undefined): string {
  if (s === null || s === undefined) return '—';
  const neg = s.startsWith('-');
  const [w = '0', f = ''] = s.replace('-', '').split('.');
  const frac = f.padEnd(6, '0');
  const cents = frac.slice(0, 2);
  const rest = frac.slice(2).replace(/0+$/, '');
  const whole = w.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '−' : ''}$${whole}.${cents}${rest && w === '0' ? rest : ''}`;
}
export const short = (a: string, n = 6) => (a.length > 2 * n + 2 ? `${a.slice(0, n + 2)}…${a.slice(-n)}` : a);
export const when = (d: string | null | undefined) => (d ? new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
export const pct = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(x >= 0.9995 ? 1 : 2)}%`);
