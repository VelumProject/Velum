import { useEffect, useRef, useState, type ReactNode } from 'react';
import { MARK_PATH, MARK_VIEWBOX } from './brand-mark.ts';
import { BRAND, onLink, usePath } from './lib.ts';

/** Velum mark: three curved blades (from the supplied logo artwork). Uses currentColor. */
export function Logo() {
  return (
    <svg viewBox={MARK_VIEWBOX} aria-hidden="true">
      <path d={MARK_PATH} fill="currentColor" />
    </svg>
  );
}

export function Nav({ right }: { right?: ReactNode }) {
  const path = usePath();
  const link = (href: string, label: string) => (
    <a href={href} onClick={onLink} className={path === href || (href !== '/' && path.startsWith(href)) ? 'on' : ''}>
      {label}
    </a>
  );
  return (
    <header className="nav">
      <div className="wrap">
        <a className="brand" href="/" onClick={onLink} aria-label={`${BRAND} home`}>
          <Logo />
          {BRAND.toLowerCase()}
        </a>
        <nav className="pillbar links" aria-label="Main">
          {link('/#how', 'How it works')}
          {link('/#code', 'Developers')}
          {link('/#privacy', 'Privacy')}
          {link('/#models', 'Models')}
          {link('/#stake', 'Token')}
          {link('/status', 'Status')}
        </nav>
        <div className="nav-right">{right}</div>
      </div>
    </header>
  );
}

export function Copy({ value, label }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="copy">
      {label && <span className="label">{label}</span>}
      <code title={value}>{value}</code>
      <button
        className="btn sm"
        onClick={async () => {
          await navigator.clipboard.writeText(value);
          setDone(true);
          setTimeout(() => setDone(false), 1400);
        }}
      >
        {done ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <h3 className="h3">{title}</h3>
        {children}
      </div>
    </div>
  );
}

export function Faq({ items }: { items: Array<[string, string]> }) {
  const [open, setOpen] = useState(0);
  return (
    <div>
      {items.map(([q, a], i) => (
        <div className="qa" key={q}>
          <button onClick={() => setOpen(open === i ? -1 : i)} aria-expanded={open === i}>
            <span className="n">{String(i + 1).padStart(2, '0')}</span>
            <span>{q}</span>
            <span className="plus">{open === i ? '−' : '+'}</span>
          </button>
          {open === i && <p>{a}</p>}
        </div>
      ))}
    </div>
  );
}

export function StatusBadge({ s }: { s: string }) {
  const ok = ['credited', 'ok', 'posted', 'committed', 'active', 'delivered', 'succeeded'].includes(s);
  const bad = ['reorged', 'rejected', 'failed', 'revoked', 'suspended'].includes(s);
  return <span className={`badge ${ok ? 'ok' : bad ? 'bad' : s === 'review' || s === 'pending' ? 'warn' : ''}`}>{s.replace('_', ' ')}</span>;
}

/**
 * Procedural hero (no image assets): a night sky with twinkling stars, a large planet whose lower half is
 * crossed by drifting veil bands, and violet mist rolling along the bottom. Rendered at low resolution,
 * quantised with a 4x4 Bayer matrix, scaled up with nearest-neighbour. Static under reduced motion or off screen.
 */
export function Dither() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext('2d')!;
    const B = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => v / 16 - 0.5);
    const PX = 4;
    const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i]! - v) * t);
    // slate night matching the page background (#1e2126) so the hero fades into the page seamlessly
    const SKY_TOP = [22, 24, 29];
    const SKY_LOW = [30, 33, 38];
    // kept mid-dark on purpose: white headline text must stay readable where it crosses the planet
    const LIT = [120, 126, 140];
    const SHADE = [38, 41, 49];
    const VEIL = [110, 116, 130]; // soft grey veil accents
    const MIST = [92, 98, 116];
    // deterministic star field (hash per cell) so stars stay put across resizes
    const hash = (x: number, y: number) => {
      let n = (x * 374761393 + y * 668265263) | 0;
      n = (n ^ (n >>> 13)) * 1274126177;
      return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
    };
    let w = 0;
    let h = 0;
    let img: ImageData;
    const resize = () => {
      // may be 0x0 before first layout (or in a hidden tab); ResizeObserver redraws at the real size
      w = Math.max(1, Math.ceil(canvas.clientWidth / PX));
      h = Math.max(1, Math.ceil(canvas.clientHeight / PX));
      canvas.width = w;
      canvas.height = h;
      img = ctx.createImageData(w, h);
    };
    const levels = 6;
    const draw = (t: number) => {
      const d = img.data;
      const narrow = w < 160;
      // keep the planet clear of the centred headline: top-right corner, smaller on mid widths
      const R = narrow ? w * 0.22 : Math.min(w * 0.13, h * 0.22);
      const cx = narrow ? w * 0.84 : w - R * 1.35;
      const cy = narrow ? h * 0.075 + R * 0.4 : h * 0.06 + R * 1.15;
      // light from the upper left
      const lx = -0.55;
      const ly = -0.6;
      const lz = Math.sqrt(Math.max(0, 1 - lx * lx - ly * ly));
      for (let y = 0; y < h; y++) {
        const fy = y / h;
        for (let x = 0; x < w; x++) {
          const sky = mix(SKY_TOP, SKY_LOW, fy);
          let c = sky;
          // stars
          const s = hash(x, y);
          if (s > 0.9965 && fy < 0.75) {
            const tw = 0.55 + 0.45 * Math.sin(t * (1.5 + s * 40) + s * 900);
            c = mix(c, [235, 230, 255], tw * 0.9);
          }
          // planet
          const dx = (x - cx) / R;
          const dy = (y - cy) / R;
          const r2 = dx * dx + dy * dy;
          if (r2 <= 1) {
            const nz = Math.sqrt(1 - r2);
            const lum = Math.max(0, dx * lx + dy * ly + nz * lz);
            c = mix(SHADE, LIT, Math.pow(lum, 1.3));
            // veil bands over the lower half, drifting sideways
            if (dy > -0.05) {
              const band = Math.sin((dy * 9 - t * 0.35) * Math.PI) * 0.5 + 0.5;
              const ripple = Math.sin(dx * 5 + t * 0.8 + dy * 3) * 0.15;
              if (band + ripple > 0.62) c = mix(c, SKY_LOW, 0.88);
              else c = mix(c, VEIL, 0.18 * (dy + 0.05));
            }
          } else if (r2 < 1.6) {
            // soft halo
            c = mix(c, LIT, Math.max(0, (1.6 - r2) / 0.6) * 0.12);
          }
          // mist waves along the bottom
          const u = x / w;
          const m1 = 0.78 - 0.05 * Math.sin(u * 7 + t * 0.12) - 0.03 * Math.sin(u * 17 - t * 0.2);
          const m2 = 0.88 - 0.04 * Math.sin(u * 5 - t * 0.09 + 2) - 0.02 * Math.sin(u * 23 + t * 0.25);
          if (fy > m1) c = mix(c, MIST, Math.min(0.55, (fy - m1) * 3.2));
          if (fy > m2) c = mix(c, VEIL, Math.min(0.35, (fy - m2) * 3));
          const o = (y * w + x) * 4;
          if (c === sky) {
            // empty sky stays smooth: dithering a near-black gradient only reads as noise
            d[o] = sky[0]!;
            d[o + 1] = sky[1]!;
            d[o + 2] = sky[2]!;
          } else {
            const th = B[(y % 4) * 4 + (x % 4)]!;
            for (let k = 0; k < 3; k++) {
              const v = c[k]! / 255 + th / (levels - 1);
              const q = Math.max(0, Math.min(255, Math.round(v * (levels - 1)) * (255 / (levels - 1))));
              // never drop below the sky: dark dither cells sit on the gradient instead of pure black
              d[o + k] = Math.max(q, sky[k]!);
            }
          }
          d[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    };
    resize();
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let raf = 0;
    let last = 0;
    let visible = true;
    const io = new IntersectionObserver(([e]) => (visible = Boolean(e?.isIntersecting)));
    io.observe(canvas);
    const loop = (ms: number) => {
      raf = requestAnimationFrame(loop);
      if (!visible || ms - last < 80) return; // ~12 fps is plenty for a slow drift
      last = ms;
      draw(ms / 1000);
    };
    draw(0);
    if (!still) raf = requestAnimationFrame(loop);
    const ro = new ResizeObserver(() => {
      resize();
      draw(last / 1000);
    });
    ro.observe(canvas);
    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
      ro.disconnect();
    };
  }, []);
  return <canvas ref={ref} aria-hidden="true" />;
}
