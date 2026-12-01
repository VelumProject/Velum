import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { modelCatalog, modelPrices } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import type { ChatRequest } from '@gw/shared';
import { Catalog, chatInputTokens, costMicro, DEFAULT_MARGIN_BPS, estimateChat, MarginTuner, type ModelInfo } from '../src/index.ts';

const model: ModelInfo = {
  id: 'm', name: 'm', maker: 'x', kind: 'chat', context: 10_000, maxOutput: 2_000, family: 'openai', imageTokens: 1600,
  vision: true, tools: true, freeTrial: false, sealed: false, createdAt: new Date(),
  price: { version: 3, inPer1m: 3_000_000n, outPer1m: 15_000_000n, unitPrice: 0n },
};
const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({ model: 'm', messages: [{ role: 'user', content: 'hello world' }], ...over });

describe('cost', () => {
  it('rounds each component up to the micro-USD', () => {
    expect(costMicro(model.price, 1, 0)).toBe(3n);
    expect(costMicro({ inPer1m: 1n, outPer1m: 1n, unitPrice: 0n }, 1, 1)).toBe(2n); // 1e-6 micro rounds up to 1
    expect(costMicro(model.price, 1_000_000, 1_000_000)).toBe(18_000_000n);
    expect(costMicro({ inPer1m: 0n, outPer1m: 0n, unitPrice: 40_000n }, 0, 0, 3)).toBe(120_000n);
  });
});

describe('estimator', () => {
  it('worst case = margined input + full output budget; max_tokens is honoured and clamped', () => {
    const e = estimateChat(req({ max_tokens: 100 }), model, DEFAULT_MARGIN_BPS);
    expect(e.maxOutput).toBe(100);
    expect(e.inputWithMargin).toBe(Math.ceil(e.inputTokens * 1.1));
    expect(e.holdMicro).toBe(costMicro(model.price, e.inputWithMargin, 100));
    expect(estimateChat(req(), model, 0).maxOutput).toBe(2_000); // default = model max
    expect(estimateChat(req({ max_tokens: 50_000 }), { ...model, context: 200_000 }, 0).maxOutput).toBe(2_000); // clamp to model max
    expect(estimateChat(req(), model, 0, { maxOutputCap: 256 }).maxOutput).toBe(256);
  });

  it('counts images, tools and schemas', () => {
    const base = chatInputTokens(req(), model).tokens;
    expect(chatInputTokens(req({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello world' }, { type: 'image_url', image_url: { url: 'https://x/y.png' } }] }] }), model).tokens).toBe(base + 1600);
    expect(chatInputTokens(req({ tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] }), model).tokens).toBeGreaterThan(base + 10);
  });

  it('shrinks the default output budget to fit the context, but rejects explicit oversize requests', () => {
    const big = 'word '.repeat(9_000);
    const e = estimateChat(req({ messages: [{ role: 'user', content: big }] }), model, 0);
    expect(e.inputWithMargin + e.maxOutput).toBeLessThanOrEqual(model.context);
    expect(() => estimateChat(req({ messages: [{ role: 'user', content: big }], max_tokens: 2_000 }), model, 0)).toThrow(/context/);
    expect(() => estimateChat(req({ messages: [{ role: 'user', content: 'word '.repeat(20_000) }] }), model, 0)).toThrow(/context/);
  });

  it('property: hold is monotonic in margin and in max_tokens', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 30_000 }), fc.integer({ min: 0, max: 30_000 }), fc.integer({ min: 1, max: 2_000 }), (m1, m2, mt) => {
        const [lo, hi] = m1 < m2 ? [m1, m2] : [m2, m1];
        expect(estimateChat(req({ max_tokens: mt }), model, lo).holdMicro <= estimateChat(req({ max_tokens: mt }), model, hi).holdMicro).toBe(true);
        expect(estimateChat(req({ max_tokens: Math.max(1, mt - 1) }), model, lo).holdMicro <= estimateChat(req({ max_tokens: mt }), model, lo).holdMicro).toBe(true);
      }),
    );
  });

  it('non-OpenAI families are counted conservatively', () => {
    const o = chatInputTokens(req({ messages: [{ role: 'user', content: 'The quick brown fox jumps over the lazy dog. '.repeat(20) }] }), model).tokens;
    const a = chatInputTokens(req({ messages: [{ role: 'user', content: 'The quick brown fox jumps over the lazy dog. '.repeat(20) }] }), { ...model, family: 'anthropic' }).tokens;
    expect(a).toBeGreaterThan(o);
  });
});

describe('catalog + margins (DB)', () => {
  let h: TestDb;
  beforeAll(async () => {
    h = await createTestDb();
    await h.db.insert(modelCatalog).values([
      { id: 'a', name: 'A', maker: 'x', kind: 'chat', context: 1000, family: 'anthropic' },
      { id: 'noprice', name: 'N', maker: 'x', kind: 'chat', context: 1000 },
      { id: 'off', name: 'O', maker: 'x', kind: 'chat', context: 1000, enabled: false },
    ]);
    await h.db.insert(modelPrices).values([
      { modelId: 'a', version: 1, inPer1m: 1n, outPer1m: 1n },
      { modelId: 'a', version: 2, inPer1m: 2n, outPer1m: 2n },
      { modelId: 'a', version: 3, inPer1m: 9n, outPer1m: 9n, effectiveFrom: new Date(Date.now() + 86_400_000) },
      { modelId: 'off', version: 1, inPer1m: 1n, outPer1m: 1n },
    ]);
  });
  afterAll(async () => {
    await h?.close();
  });

  it('uses the latest price version already in effect; hides unpriced/disabled models', async () => {
    const c = new Catalog(h.db);
    const a = await c.get('a');
    expect(a?.price).toMatchObject({ version: 2, inPer1m: 2n });
    expect(a?.family).toBe('anthropic');
    expect(await c.get('noprice')).toBeUndefined();
    expect(await c.get('off')).toBeUndefined();
  });

  it('raises the margin on overage, never lowers it', async () => {
    const t = new MarginTuner(h.db);
    expect(await t.get('a')).toBe(DEFAULT_MARGIN_BPS);
    const m1 = await t.recordOverage('a', 100, 150); // needed +50% (+5% headroom)
    expect(m1).toBe(5_500);
    const m2 = await t.recordOverage('a', 100, 101);
    expect(m2).toBeGreaterThanOrEqual(m1);
    expect(await new MarginTuner(h.db).get('a')).toBe(m2); // persisted
  });
});
