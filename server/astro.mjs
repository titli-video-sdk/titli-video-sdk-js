// Client for the Titli Astro API (Vedic astrology and panchang by server API). Zero dependencies (Node 20+ fetch and
// crypto). Server to server only: it signs every call with your project key (key_id:key_secret as HTTP Basic auth),
// so keep it on your server. The App Key can never call this API.
// Reference: https://videosdk.titliapp.com/docs/astro (OpenAPI: https://videosdk.titliapp.com/docs/astro-openapi.json)
import crypto from 'node:crypto';

export const ASTRO_BASE_URL = 'https://api-videosdk.titliapp.com';
export const ASTRO_NAMES = Object.freeze(['en', 'hi', 'both', 'none']);
// Only these statuses can succeed on a later try, and every Astro error is free, so retrying them costs nothing.
// A retry reuses the same Idempotency-Key and body, so a 200 that was lost on the way is not charged twice.
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_WAIT_S = 30;

/** An Astro API refusal. `error` is the whole error object the API sent; nothing in it was charged. */
export class TitliAstroError extends Error {
  constructor(status, error = {}, retryAfter = null) {
    super(error.message || `HTTP ${status}`);
    this.name = 'TitliAstroError';
    this.status = status;
    this.code = error.code || 'http_error';
    this.errorCode = error.error_code || null;
    this.userCode = error.user_code || null;
    this.userMessage = error.user_message || null;
    this.requestId = error.request_id || null;
    this.field = error.field || null;
    this.reason = error.reason || null;
    this.candidates = error.candidates || null;
    this.recommended = error.recommended ?? null;
    this.retryAfter = retryAfter; // seconds, from Retry-After on a 429 or 503
    this.error = error;
  }
}

/** A random 32-character hex key: the form the API accepts (8 to 64 of [A-Za-z0-9_-]). */
export const newIdempotencyKey = () => crypto.randomUUID().replaceAll('-', '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TitliAstro {
  /**
   * @param {{ keyId: string, keySecret: string, baseUrl?: string, names?: string, timeoutMs?: number,
   *           maxRetries?: number, fetch?: typeof fetch }} options
   */
  constructor({ keyId, keySecret, baseUrl = ASTRO_BASE_URL, names = 'both', timeoutMs = 15000, maxRetries = 2, fetch: fetchImpl } = {}) {
    if (!keyId || !keySecret) throw new Error('keyId and keySecret are required (a project key whose products include Astro)');
    if (!ASTRO_NAMES.includes(names)) throw new Error(`names must be one of: ${ASTRO_NAMES.join(', ')}`);
    this.baseUrl = String(baseUrl).replace(/\/$/, '');
    this.auth = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    this.names = names;
    this.timeoutMs = timeoutMs;
    this.maxRetries = Math.max(0, maxRetries | 0);
    this.fetch = fetchImpl || globalThis.fetch;
    if (typeof this.fetch !== 'function') throw new Error('fetch is not available: use Node.js 20 or later, or pass options.fetch');
  }

  /**
   * POST one route. `route` is the path after /v1/astro/ (for example 'chart' or 'panchang/month'). Use it for routes
   * switched on after this release; the named methods below cover the routes switched on today.
   * @param {string} route @param {object} body
   * @param {{ names?: string, idempotencyKey?: string, timeoutMs?: number, maxRetries?: number, signal?: AbortSignal }} [opts]
   */
  async call(route, body, opts = {}) {
    const clean = String(route).replace(/^\/+/, '').replace(/^v1\/astro\//, '');
    if (!/^[a-z0-9-]+(\/[a-z0-9-]+)*$/.test(clean)) throw new Error(`not an Astro route: ${route}`);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('body must be a JSON object');
    const names = opts.names ?? this.names;
    if (!ASTRO_NAMES.includes(names)) throw new Error(`names must be one of: ${ASTRO_NAMES.join(', ')}`);
    // One key per logical call, kept across our own retries (same key + same body = not charged again).
    const idempotencyKey = opts.idempotencyKey ?? newIdempotencyKey();
    const payload = JSON.stringify(body);
    const maxRetries = opts.maxRetries ?? this.maxRetries;
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    for (let attempt = 0; ; attempt++) {
      const res = await this.#send(clean, payload, names, idempotencyKey, timeoutMs, opts.signal);
      const data = await res.json().catch(() => ({}));
      if (res.ok) return data;
      const wait = Number(res.headers.get('retry-after'));
      const err = new TitliAstroError(res.status, data.error || {}, wait > 0 ? wait : null);
      if (!RETRY_STATUSES.has(res.status) || attempt >= maxRetries) throw err;
      // Retry-After when given (capped), else a short exponential backoff with jitter.
      const delayS = err.retryAfter ? Math.min(err.retryAfter, MAX_RETRY_WAIT_S) : Math.min(0.25 * 2 ** attempt, 4) * (0.5 + Math.random() / 2);
      await sleep(delayS * 1000);
    }
  }

  async #send(route, payload, names, idempotencyKey, timeoutMs, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return this.fetch(`${this.baseUrl}/v1/astro/${route}`, {
      method: 'POST',
      headers: { Authorization: this.auth, 'Content-Type': 'application/json', 'X-Astro-Names': names, 'Idempotency-Key': idempotencyKey },
      body: payload,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }

  // ---- Routes switched on (early access, first group). Each resolves { meta, data, names, api }.
  chart(body, opts) { return this.call('chart', body, opts); }
  chartVargas(body, opts) { return this.call('chart/vargas', body, opts); }
  chartAshtakavarga(body, opts) { return this.call('chart/ashtakavarga', body, opts); }
  chartSensitivity(body, opts) { return this.call('chart/sensitivity', body, opts); }
  dashaVimshottari(body, opts) { return this.call('dasha/vimshottari', body, opts); }
  dashaVimshottariChildren(body, opts) { return this.call('dasha/vimshottari/children', body, opts); }
  doshasManglik(body, opts) { return this.call('doshas/manglik', body, opts); }
  yogas(body, opts) { return this.call('yogas', body, opts); }
  /** Month panchang for a listed place (see the docs' listed places). */
  panchangMonth(body, opts) { return this.call('panchang/month', body, opts); }
}
