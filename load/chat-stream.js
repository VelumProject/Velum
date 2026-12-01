// k6 load test: 500 concurrent streaming chat completions against a deployed stack on the mock provider.
//
//   GATEWAY_URL=http://localhost:8080 API_KEYS=gw_live_a,gw_live_b k6 run load/chat-stream.js
//   DATABASE_URL=postgres://gw:gw@localhost:5432/gw pnpm invariants      # must print "ok": true afterwards
//
// Keys: create a few funded keys first (e.g. the seeded demo account), comma-separated in API_KEYS.
// Thresholds fail the run on any non-200, a missing receipt / [DONE], or slow first bytes.
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const GATEWAY = __ENV.GATEWAY_URL || 'http://localhost:8080';
const KEYS = (__ENV.API_KEYS || '').split(',').filter(Boolean);
const MODEL = __ENV.MODEL || 'mock/chat-small';
const STREAMS = Number(__ENV.STREAMS || 500);

const receipts = new Counter('receipts_ok');
const charged = new Trend('charged_micro_usd');

export const options = {
  scenarios: {
    streams: {
      executor: 'constant-vus',
      vus: STREAMS,
      duration: __ENV.DURATION || '2m',
    },
  },
  thresholds: {
    http_req_failed: ['rate==0'],
    checks: ['rate==1'],
    http_req_waiting: ['p(95)<2000'], // time to first byte of the stream
  },
};

export function setup() {
  if (!KEYS.length) throw new Error('set API_KEYS=key1,key2,...');
}

export default function () {
  const key = KEYS[(__VU + __ITER) % KEYS.length];
  const res = http.post(
    `${GATEWAY}/v1/chat/completions`,
    JSON.stringify({ model: MODEL, stream: true, stream_options: { include_usage: true }, max_tokens: 64, messages: [{ role: 'user', content: `load ${__VU}-${__ITER}` }] }),
    { headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, timeout: '60s' },
  );
  const body = res.body || '';
  const line = body.split('\n\n').find((e) => e.startsWith(': receipt '));
  const ok = check(res, {
    'status 200': (r) => r.status === 200,
    'ends with [DONE]': () => body.includes('data: [DONE]'),
    'has receipt': () => Boolean(line),
  });
  if (ok && line) {
    receipts.add(1);
    const r = JSON.parse(line.slice(10));
    charged.add(Math.round(Number(r.charged_usd) * 1e6));
  }
}
