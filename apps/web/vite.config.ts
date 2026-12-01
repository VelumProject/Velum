import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The console talks to the API on the SAME origin (session cookie is SameSite=Lax, CSRF checks Origin):
// in dev Vite proxies /api and /v1; in production put the web app and the API behind one origin.
export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.WEB_PORT ?? 3000),
    strictPort: true,
    // behind a public domain (demo deploy): accept that Host and point HMR at the proxy's HTTPS port
    ...(process.env.PUBLIC_HOST ? { allowedHosts: [process.env.PUBLIC_HOST], hmr: { clientPort: 443, protocol: 'wss' } } : {}),
    proxy: {
      '/api': { target: process.env.API_URL ?? 'http://127.0.0.1:8081', changeOrigin: false },
      '/v1': { target: process.env.GATEWAY_URL ?? 'http://127.0.0.1:8080', changeOrigin: false },
    },
  },
  build: { sourcemap: false, target: 'es2022' },
});
