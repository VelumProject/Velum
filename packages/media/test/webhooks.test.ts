import { describe, expect, it } from 'vitest';
import { isPrivateAddress, postJson, signPayload, validateWebhookUrl, verifySignature } from '../src/index.ts';

describe('webhook signatures', () => {
  it('verify round-trips and rejects tampering and stale timestamps', () => {
    const body = '{"id":"evt_1"}';
    const h = signPayload('whsec_x', body, 1_000);
    expect(verifySignature('whsec_x', h, body, 300, 1_100)).toBe(true);
    expect(verifySignature('whsec_x', h, body + ' ', 300, 1_100)).toBe(false);
    expect(verifySignature('whsec_x', h, body, 300, 2_000)).toBe(false);
    expect(verifySignature('whsec_x', 'garbage', body)).toBe(false);
  });
});

describe('SSRF guard', () => {
  const strict = { allowPrivate: false };
  it('classifies private/reserved addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) expect(isPrivateAddress(ip)).toBe(false);
  });
  it('requires https, public hosts, no credentials', () => {
    expect(() => validateWebhookUrl('http://example.com/h', strict)).toThrow(/https/);
    expect(() => validateWebhookUrl('https://localhost/h', strict)).toThrow(/public/);
    expect(() => validateWebhookUrl('https://169.254.169.254/latest/meta-data', strict)).toThrow(/public/);
    expect(() => validateWebhookUrl('https://[::1]/h', strict)).toThrow(/public/);
    expect(() => validateWebhookUrl('https://u:p@example.com/h', strict)).toThrow(/credentials/);
    expect(validateWebhookUrl('https://hooks.example.com/x', strict).hostname).toBe('hooks.example.com');
  });
  it('re-checks resolved addresses at connect time (DNS rebinding)', async () => {
    // "localhost" passes no IP-literal check but resolves to loopback: the connect-time lookup must refuse it.
    await expect(postJson(new URL('http://localhost.:9/x'), '{}', {}, strict, 1_000)).rejects.toThrow(/private address/);
  });
});
