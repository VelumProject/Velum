import { describe, expect, it } from 'vitest';
import type { ChatResponse } from '@gw/shared';
import { chatRequest, droppedKeys } from '@gw/shared';
import { previewOf, Redactor, scrubChatResponse, scrubChunk } from '../src/index.ts';

describe('request allow-list', () => {
  it('strips unknown and identifying fields at every level', () => {
    const raw = {
      model: 'm',
      user: 'alice',
      store: true,
      metadata: { a: 1 },
      messages: [{ role: 'user', content: 'hi', name: 'Alice Smith', extra: 1 }],
      tools: [{ type: 'function', function: { name: 'f', parameters: {} }, vendor_ext: true }],
    };
    const r = chatRequest.parse(raw);
    expect(r).not.toHaveProperty('user');
    expect(r).not.toHaveProperty('store');
    expect(r.messages[0]).toEqual({ role: 'user', content: 'hi' });
    expect(r.tools![0]).not.toHaveProperty('vendor_ext');
    expect(droppedKeys(raw, chatRequest)).toEqual(['user', 'store', 'metadata']);
  });
});

describe('PII redaction', () => {
  const r = new Redactor();
  it('replaces common PII with stable placeholders', async () => {
    const out = await r.redactText('Email jane.doe@example.com twice: jane.doe@example.com, bob@x.io. Card 4242 4242 4242 4242, not 1234 5678 9012 3456. Call +44 20 7946 0958. SSN 123-45-6789. From 10.1.2.3. Wallet 0x52908400098527886E0F7030069857D2E4169EE7.');
    expect(out).toBe('Email [EMAIL_1] twice: [EMAIL_1], [EMAIL_2]. Card [CARD_1], not 1234 5678 9012 3456. Call [PHONE_1]. SSN [SSN_1]. From [IP_1]. Wallet [ETH_ADDRESS_1].');
  });
  it('supports an NER hook and leaves non-PII alone', async () => {
    const ner = new Redactor({ ner: async (t) => [{ start: t.indexOf('Alice'), end: t.indexOf('Alice') + 5, label: 'person' }] });
    expect(await ner.redactText('Hi Alice, meeting at 3pm in room 42')).toBe('Hi [PERSON_1], meeting at 3pm in room 42');
  });
  it('redacts across messages and tool-call arguments', async () => {
    const req = await r.redactChat({
      model: 'm',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'me@a.com' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
        { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'f', arguments: '{"to":"me@a.com"}' } }] },
      ],
    });
    expect(JSON.stringify(req)).not.toContain('me@a.com');
    expect(JSON.stringify(req)).toContain('data:image/png;base64,AAAA');
    expect(JSON.stringify(req.messages[1])).toContain('[EMAIL_1]');
  });
});

describe('response scrubbing', () => {
  const ids = { callId: 'abc', model: 'pub/model', created: 1 };
  it('rebuilds responses from the allow-list only', () => {
    const upstream = {
      id: 'chatcmpl-UPSTREAM',
      object: 'chat.completion',
      created: 99,
      model: 'upstream-model-v3',
      system_fingerprint: 'fp_x',
      provider: 'acme',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi', annotations: [] }, finish_reason: 'stop', logprobs: null }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, prompt_tokens_details: { cached_tokens: 1 } },
    } as unknown as ChatResponse;
    const s = scrubChatResponse(upstream, ids);
    expect(s).toEqual({
      id: 'chatcmpl-abc',
      object: 'chat.completion',
      created: 1,
      model: 'pub/model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    });
    expect(JSON.stringify(s)).not.toMatch(/UPSTREAM|upstream-model|fp_x|acme/);
  });
  it('drops empty chunks and usage from stream chunks', () => {
    expect(scrubChunk({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'u', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }, ids)).toBeNull();
    const c = scrubChunk({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'u', choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }] }, ids);
    expect(c).toEqual({ id: 'chatcmpl-abc', object: 'chat.completion.chunk', created: 1, model: 'pub/model', choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }] });
  });
  it('preview masks pooled credentials', () => {
    const p = previewOf({ method: 'POST', url: 'https://api.example.com/v1/messages', headers: { 'x-api-key': 'sk-secret', 'content-type': 'application/json' }, body: { a: 1 } }, { provider: 'p', droppedFields: [], redacted: false });
    expect(JSON.stringify(p)).not.toContain('sk-secret');
    expect(p.headers['x-api-key']).toBe('[pooled platform key]');
  });
});
