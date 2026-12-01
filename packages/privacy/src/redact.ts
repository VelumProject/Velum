import type { ChatRequest } from '@gw/shared';

/** A span the NER hook wants replaced, e.g. { start, end, label: 'PERSON' }. */
export interface Span {
  start: number;
  end: number;
  label: string;
}
/** Optional named-entity recognizer (runs in-process; must not call out to third parties). */
export type NerHook = (text: string) => Promise<Span[]>;

function luhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

interface Rule {
  label: string;
  re: RegExp;
  check?: (m: string) => boolean;
}

/** Order matters: more specific patterns first. */
const RULES: Rule[] = [
  { label: 'EMAIL', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { label: 'CARD', re: /\b(?:\d[ -]?){13,19}\b/g, check: (m) => luhn(m.replace(/\D/g, '')) },
  { label: 'IBAN', re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g },
  { label: 'SSN', re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { label: 'IP', re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g },
  { label: 'PHONE', re: /(?<![\w])\+?\d[\d\s().-]{7,}\d(?![\w])/g, check: (m) => {
    const n = m.replace(/\D/g, '').length;
    return n >= 9 && n <= 15; // E.164 maximum is 15 digits
  } },
  { label: 'ETH_ADDRESS', re: /\b0x[0-9a-fA-F]{40}\b/g },
];

/**
 * Replace PII with stable placeholders ([EMAIL_1], [PHONE_2], ...). The same value gets the same placeholder
 * within one request, so the model can still refer to "the second email". Placeholders are NOT reversed in the
 * response: the gateway never keeps a mapping (nothing to leak).
 */
export class Redactor {
  readonly #ner: NerHook | undefined;
  constructor(opts: { ner?: NerHook } = {}) {
    this.#ner = opts.ner;
  }

  async redactText(text: string, seen: Map<string, string> = new Map(), counters: Map<string, number> = new Map()): Promise<string> {
    const placeholder = (label: string, value: string) => {
      const key = `${label}:${value}`;
      let p = seen.get(key);
      if (!p) {
        const n = (counters.get(label) ?? 0) + 1;
        counters.set(label, n);
        p = `[${label}_${n}]`;
        seen.set(key, p);
      }
      return p;
    };
    let out = text;
    for (const r of RULES) {
      out = out.replace(r.re, (m) => (r.check && !r.check(m) ? m : placeholder(r.label, m)));
    }
    if (this.#ner) {
      const spans = (await this.#ner(out)).filter((s) => s.start >= 0 && s.end <= out.length && s.start < s.end).sort((a, b) => b.start - a.start);
      for (const s of spans) out = out.slice(0, s.start) + placeholder(s.label.toUpperCase(), out.slice(s.start, s.end)) + out.slice(s.end);
    }
    return out;
  }

  /** Redact every text part of every message (images and tool schemas are left as-is). */
  async redactChat(req: ChatRequest): Promise<ChatRequest> {
    const seen = new Map<string, string>();
    const counters = new Map<string, number>();
    const t = (s: string) => this.redactText(s, seen, counters);
    const messages = await Promise.all(
      req.messages.map(async (m) => {
        if (m.role === 'assistant') {
          const content = m.content == null ? m.content : typeof m.content === 'string' ? await t(m.content) : await Promise.all(m.content.map(async (p) => ({ ...p, text: await t(p.text) })));
          const tool_calls = m.tool_calls ? await Promise.all(m.tool_calls.map(async (c) => ({ ...c, function: { ...c.function, arguments: await t(c.function.arguments) } }))) : undefined;
          return { ...m, content, ...(tool_calls ? { tool_calls } : {}) };
        }
        if (typeof m.content === 'string') return { ...m, content: await t(m.content) };
        const parts = await Promise.all(m.content.map(async (p) => (p.type === 'text' ? { ...p, text: await t(p.text) } : p)));
        return { ...m, content: parts } as typeof m;
      }),
    );
    return { ...req, messages };
  }
}
