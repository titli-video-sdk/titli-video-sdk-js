// Run: npm test. The Astro client against a mocked fetch: no network.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../server/astro.mjs');
// The synthetic birth of the API's sandbox samples (no real person): 1 Jan 2000, 12:00 India time, Mumbai.
const BIRTH = { date: '2000-01-01', time: '12:00', time_known: 'exact', place: { lat: 19.0728, lon: 72.8826, zone: 'Asia/Kolkata' } };
const OK = { meta: { request_id: 'm1' }, data: { ok: true }, names: {}, api: { api_version: 'v1', request_id: 'r1', units: 1, charge: 0.2, currency: 'INR', price_rev: 1 } };

function mockFetch(answers) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json', ...(a.headers || {}) } });
  };
  return { fn, calls };
}
const client = async (answers, extra = {}) => {
  const { TitliAstro } = await load();
  const m = mockFetch(answers);
  return { m, astro: new TitliAstro({ keyId: 'kid', keySecret: 'secret', fetch: m.fn, ...extra }) };
};
const errBody = (status, code, error_code, extra = {}) => ({ error: { code, error_code, user_code: 'XX-' + status, user_message: 'msg', message: 'm', request_id: 'req-' + status, ...extra } });

test('chart: POST to the route with Basic auth, names, idempotency key and the JSON body', async () => {
  const { m, astro } = await client([{ status: 200, body: OK }]);
  const out = await astro.chart({ birth: BIRTH });
  assert.deepEqual(out, OK);
  const { url, init } = m.calls[0];
  assert.equal(url, 'https://api-videosdk.titliapp.com/v1/astro/chart');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Basic ' + Buffer.from('kid:secret').toString('base64'));
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(init.headers['X-Astro-Names'], 'both');
  assert.match(init.headers['Idempotency-Key'], /^[0-9a-f]{32}$/);
  assert.deepEqual(JSON.parse(init.body), { birth: BIRTH });
});

test('every named method hits its own route', async () => {
  const { m, astro } = await client([{ status: 200, body: OK }]);
  const routes = {
    chartVargas: 'chart/vargas', chartAshtakavarga: 'chart/ashtakavarga', chartSensitivity: 'chart/sensitivity',
    dashaVimshottari: 'dasha/vimshottari', dashaVimshottariChildren: 'dasha/vimshottari/children',
    doshasManglik: 'doshas/manglik', yogas: 'yogas', panchangMonth: 'panchang/month',
  };
  for (const [method, route] of Object.entries(routes)) {
    await astro[method]({ birth: BIRTH });
    assert.equal(m.calls.at(-1).url, `https://api-videosdk.titliapp.com/v1/astro/${route}`, method);
  }
});

test('call(): generic route, own key, names and base URL are honoured', async () => {
  const { m, astro } = await client([{ status: 200, body: OK }], { baseUrl: 'https://example.test/', names: 'hi' });
  await astro.call('/v1/astro/panchang/vrats', { place: {} }, { idempotencyKey: 'abcdefgh12', names: 'none' });
  assert.equal(m.calls[0].url, 'https://example.test/v1/astro/panchang/vrats');
  assert.equal(m.calls[0].init.headers['Idempotency-Key'], 'abcdefgh12');
  assert.equal(m.calls[0].init.headers['X-Astro-Names'], 'none');
  await astro.call('yogas', { birth: BIRTH });
  assert.equal(m.calls[1].init.headers['X-Astro-Names'], 'hi');
});

test('bad input is refused before any request', async () => {
  const { TitliAstro } = await load();
  assert.throws(() => new TitliAstro({ keyId: 'k' }), /keyId and keySecret/);
  assert.throws(() => new TitliAstro({ keyId: 'k', keySecret: 's', names: 'fr' }), /names must be/);
  const { m, astro } = await client([{ status: 200, body: OK }]);
  await assert.rejects(astro.call('../admin', {}), /not an Astro route/);
  await assert.rejects(astro.call('chart', null), /JSON object/);
  await assert.rejects(astro.call('chart', [1]), /JSON object/);
  await assert.rejects(astro.chart({ birth: BIRTH }, { names: 'xx' }), /names must be/);
  assert.equal(m.calls.length, 0);
});

test('a 401 is not retried and carries the whole envelope', async () => {
  const { TitliAstroError } = await load();
  const { m, astro } = await client([{ status: 401, body: errBody(401, 'unauthorized', 'AUTH_INVALID', { docs_url: 'https://videosdk.titliapp.com/docs/errors#AUTH_INVALID' }) }]);
  const e = await astro.chart({ birth: BIRTH }).catch((x) => x);
  assert.ok(e instanceof TitliAstroError);
  assert.equal(e.status, 401);
  assert.equal(e.code, 'unauthorized');
  assert.equal(e.errorCode, 'AUTH_INVALID');
  assert.equal(e.userCode, 'XX-401');
  assert.equal(e.requestId, 'req-401');
  assert.equal(e.error.docs_url, 'https://videosdk.titliapp.com/docs/errors#AUTH_INVALID');
  assert.equal(m.calls.length, 1);
});

test('409 time-standard choice exposes candidates; 400 exposes field', async () => {
  const cands = [{ key: 'IST' }, { key: 'LMT' }];
  let { astro } = await client([{ status: 409, body: errBody(409, 'time_standard_required', 'TIME_STANDARD_REQUIRED', { candidates: cands, recommended: 'IST' }) }]);
  let e = await astro.chart({ birth: BIRTH }).catch((x) => x);
  assert.deepEqual(e.candidates, cands);
  assert.equal(e.recommended, 'IST');
  ({ astro } = await client([{ status: 400, body: errBody(400, 'invalid_input', 'INVALID_INPUT', { field: '/birth/date' }) }]));
  e = await astro.chart({ birth: BIRTH }).catch((x) => x);
  assert.equal(e.field, '/birth/date');
});

test('429 and 503 are retried with the SAME idempotency key, honouring Retry-After', async () => {
  const { m, astro } = await client([
    { status: 429, body: errBody(429, 'rate_limited', 'RATE_LIMITED', { reason: 'key' }), headers: { 'retry-after': '0.01' } },
    { status: 503, body: errBody(503, 'astro_busy', 'ASTRO_BUSY', { reason: 'queue' }), headers: { 'retry-after': '0.01' } },
    { status: 200, body: OK },
  ]);
  const out = await astro.chart({ birth: BIRTH });
  assert.deepEqual(out, OK);
  assert.equal(m.calls.length, 3);
  const keys = new Set(m.calls.map((c) => c.init.headers['Idempotency-Key']));
  assert.equal(keys.size, 1);
  assert.equal(new Set(m.calls.map((c) => c.init.body)).size, 1);
});

test('retries stop at maxRetries and the last error is thrown with retryAfter', async () => {
  const { m, astro } = await client([{ status: 503, body: errBody(503, 'astro_not_available', 'ASTRO_NOT_AVAILABLE', { reason: 'disabled' }), headers: { 'retry-after': '0.01' } }], { maxRetries: 1 });
  const e = await astro.chart({ birth: BIRTH }).catch((x) => x);
  assert.equal(e.status, 503);
  assert.equal(e.reason, 'disabled');
  assert.equal(e.retryAfter, 0.01);
  assert.equal(m.calls.length, 2);
});

test('402 and 403 are never retried', async () => {
  for (const [s, code] of [[402, 'insufficient_balance'], [403, 'astro_terms_not_accepted']]) {
    const { m, astro } = await client([{ status: s, body: errBody(s, code, code.toUpperCase()) }]);
    const e = await astro.yogas({ birth: BIRTH }).catch((x) => x);
    assert.equal(e.status, s);
    assert.equal(m.calls.length, 1);
  }
});

test('a non-JSON error body still gives a TitliAstroError', async () => {
  const { TitliAstro, TitliAstroError } = await load();
  const astro = new TitliAstro({ keyId: 'k', keySecret: 's', maxRetries: 0, fetch: async () => new Response('<html>bad gateway</html>', { status: 502 }) });
  const e = await astro.chart({ birth: BIRTH }).catch((x) => x);
  assert.ok(e instanceof TitliAstroError);
  assert.equal(e.status, 502);
  assert.equal(e.code, 'http_error');
});

test('the server entry point re-exports the Astro client', async () => {
  const s = await import('../server/index.mjs');
  const a = await load();
  assert.equal(s.TitliAstro, a.TitliAstro);
  assert.equal(s.TitliAstroError, a.TitliAstroError);
});
