import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createMockProvider } from '../src/server.ts';

const server = createMockProvider();
let base = '';
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});

const chat = (body: object) => fetch(`${base}/v1/chat/completions`, { method: 'POST', body: JSON.stringify(body) });

it('is deterministic including usage', async () => {
  const req = { model: 'chat-small', messages: [{ role: 'user', content: 'hi' }], max_tokens: 5 };
  const a = (await (await chat(req)).json()) as { usage: { completion_tokens: number } };
  const b = (await (await chat(req)).json()) as typeof a;
  expect(a).toEqual(b);
  expect(a.usage.completion_tokens).toBe(5);
});

it('streams SSE with a final usage chunk', async () => {
  const text = await (await chat({ model: 'chat-small', messages: [], max_tokens: 3, stream: true, stream_options: { include_usage: true } })).text();
  const events = text.trim().split('\n\n');
  expect(events.at(-1)).toBe('data: [DONE]');
  expect(JSON.parse(events.at(-2)!.slice(6)).usage.completion_tokens).toBe(3);
});

it('simulates upstream failures', async () => {
  expect((await chat({ model: 'x-fail-500', messages: [] })).status).toBe(500);
  expect((await chat({ model: 'x-fail-429', messages: [] })).status).toBe(429);
});
