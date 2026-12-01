import { Writable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createLogger, createRegistry, Readiness, scrubString, startOpsServer } from '../src/index.ts';

function capture() {
  const lines: string[] = [];
  const dest = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { lines, dest };
}

const ADDR = '0x1234567890abcdef1234567890ABCDEF12345678';

describe('logger redaction', () => {
  it('redacts sensitive keys at multiple depths', () => {
    const { lines, dest } = capture();
    const log = createLogger({ service: 't', destination: dest });
    log.info(
      {
        prompt: 'tell me a secret',
        req: { headers: { authorization: 'Bearer sk' }, ip: '10.0.0.1' },
        call: { body: { messages: [{ role: 'user', content: 'hi there' }] } },
        apiKey: 'gw_live_xxx',
        ok: 'kept',
      },
      'request',
    );
    const out = lines.join('');
    for (const leaked of ['tell me a secret', 'Bearer sk', '10.0.0.1', 'hi there', 'gw_live_xxx']) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain('kept');
  });

  it('scrubs addresses and IPs inside free-form strings and messages', () => {
    const { lines, dest } = capture();
    const log = createLogger({ service: 't', destination: dest });
    log.info({ note: `from ${ADDR} at 192.168.1.20` }, `user ${ADDR} via 2001:db8:85a3:0:0:8a2e:370:7334`);
    log.error({ err: new Error(`boom for ${ADDR}`) }, 'failed');
    const out = lines.join('');
    expect(out).not.toContain(ADDR);
    expect(out).not.toContain('192.168.1.20');
    expect(out).not.toContain('2001:db8:85a3');
    expect(out).toContain('0x1234…5678');
  });

  it('scrubString leaves tx hashes intact (64 hex)', () => {
    const tx = '0x' + 'ab'.repeat(32);
    expect(scrubString(tx)).toBe(tx);
  });
});

describe('ops server', () => {
  it('serves healthz, readyz and metrics', async () => {
    const registry = createRegistry('t', { defaultMetrics: false });
    const readiness = new Readiness().add('db', async () => {}).add('bad', async () => {
      throw new Error('down');
    });
    const server = await startOpsServer({ port: 0, host: '127.0.0.1', registry, readiness });
    const { port } = server.address() as AddressInfo;
    try {
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
      const r = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ ok: false, checks: { db: 'ok', bad: 'fail' } });
      expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(200);
    } finally {
      server.close();
    }
  });
});
