// Tiny client for the Titli Video SDK REST API. Zero dependencies (Node 20+ fetch and crypto).
// Keep TITLI_KEY_SECRET on your server only.
import crypto from 'node:crypto';

// `error` is the API's whole error object: code, message, error_code, user_code, user_message (a neutral sentence
// you can show your user as is), docs_url, and what the code adds (for example `price` on gift_price_changed).
export class TitliError extends Error {
  constructor(status, code, message, error = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.error = error;
    this.userMessage = error.user_message || null;
    this.userCode = error.user_code || null;
    this.retryAfter = null; // seconds, from the Retry-After header of a 429
  }
}

export class TitliClient {
  constructor({ baseUrl = 'https://api-videosdk.titliapp.com', keyId, keySecret } = {}) {
    if (!keyId || !keySecret) throw new Error('keyId and keySecret are required');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.auth = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  }

  async request(method, path, body) {
    const res = await fetch(this.baseUrl + path, {
      method,
      headers: { Authorization: this.auth, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new TitliError(res.status, data.error?.code || 'http_error', data.error?.message || `HTTP ${res.status}`, data.error || {});
      const wait = Number(res.headers.get('retry-after'));
      if (wait > 0) err.retryAfter = wait;
      throw err;
    }
    return data;
  }

  me() { return this.request('GET', '/v1/me'); }
  balance() { return this.request('GET', '/v1/balance'); }
  endUser(endUserId) { return this.request('GET', `/v1/end-users/${encodeURIComponent(endUserId)}`); }
  createCall({ type = 'video', payerEndUserId, maxDurationSeconds, metadata } = {}) {
    return this.request('POST', '/v1/calls', { type, payer_end_user_id: payerEndUserId, max_duration_seconds: maxDurationSeconds, metadata });
  }
  getCall(callId) { return this.request('GET', `/v1/calls/${callId}`); }
  listCalls(params = {}) { return this.request('GET', '/v1/calls?' + new URLSearchParams(params)); }
  token(callId, { endUserId, role = 'user', name, ttlSeconds } = {}) {
    return this.request('POST', `/v1/calls/${callId}/tokens`, { end_user_id: endUserId, role, name, ttl_seconds: ttlSeconds });
  }
  endCall(callId) { return this.request('POST', `/v1/calls/${callId}/end`); }
  removeParticipant(callId, endUserId) { return this.request('POST', `/v1/calls/${callId}/participants/${encodeURIComponent(endUserId)}/remove`); }
  muteParticipant(callId, endUserId) { return this.request('POST', `/v1/calls/${callId}/participants/${encodeURIComponent(endUserId)}/mute`); }
  receipt(callId) { return this.request('GET', `/v1/calls/${callId}/receipt`); }
  usage({ from, to } = {}) { return this.request('GET', '/v1/usage?' + new URLSearchParams(Object.fromEntries(Object.entries({ from, to }).filter(([, v]) => v)))); }
  publicKey() { return this.request('GET', '/v1/receipts/public-key'); }

  // ---- Live Streamers Pool (viewer mode). Returns { viewer_id, token, livekit_url, room, expires_at };
  // hand livekit_url + token to the app, which joins with TitliCall.join (viewer mode is picked from the token).
  liveStreams({ type } = {}) { return this.request('GET', '/v1/live-streams' + (type ? '?' + new URLSearchParams({ type }) : '')); }
  joinLiveStream(ref, { endUserId, name } = {}) {
    return this.request('POST', `/v1/live-streams/${encodeURIComponent(ref)}/join`, { end_user_id: endUserId, name });
  }
  leaveLiveStream(ref, { endUserId } = {}) {
    return this.request('POST', `/v1/live-streams/${encodeURIComponent(ref)}/leave`, { end_user_id: endUserId });
  }
  renewLiveStreamToken(ref, { endUserId } = {}) {
    return this.request('POST', `/v1/live-streams/${encodeURIComponent(ref)}/token`, { end_user_id: endUserId });
  }

  // ---- Gifts (https://videosdk.titliapp.com/docs/gifts). The list carries your cost, your price and what you keep per gift: give your app
  // giftsForApp(list), never the list itself. A send debits your balance; `clientRequestId` makes a retry safe.
  gifts({ includeHidden = false } = {}) { return this.request('GET', '/v1/gifts' + (includeHidden ? '?include=hidden' : '')); }
  giftSettings() { return this.request('GET', '/v1/gifts/settings'); }
  updateGiftSettings({ enabled, defaultMarkupPct } = {}) { return this.request('PATCH', '/v1/gifts/settings', { enabled, default_markup_pct: defaultMarkupPct }); }
  // price: your price for one gift (null = no price of your own: the Gift list price, plus your default markup if you set one); hidden: true takes it out of your list.
  updateGift(giftId, { hidden, price } = {}) { return this.request('PUT', `/v1/gifts/${encodeURIComponent(giftId)}`, { hidden, price }); }
  sendCallGift(callId, { giftId, count = 1, clientRequestId, expectedPrice } = {}) {
    return this.request('POST', `/v1/live-hosts/calls/${encodeURIComponent(callId)}/gifts`, { gift_id: giftId, count, client_request_id: clientRequestId, expected_price: expectedPrice });
  }
  sendLiveStreamGift(ref, { endUserId, giftId, count = 1, clientRequestId, expectedPrice } = {}) {
    return this.request('POST', `/v1/live-streams/${encodeURIComponent(ref)}/gifts`, { end_user_id: endUserId, gift_id: giftId, count, client_request_id: clientRequestId, expected_price: expectedPrice });
  }
  giftSends(params = {}) { return this.request('GET', '/v1/gifts/sends?' + new URLSearchParams(params)); }
  giftSend(id) { return this.request('GET', `/v1/gifts/sends/${encodeURIComponent(id)}`); }
  giftStats(params = {}) { return this.request('GET', '/v1/gifts/stats?' + new URLSearchParams(params)); }
}

// What your app needs of the gift list: the gifts with YOUR price. Your cost and what you keep stay on your server.
export function giftsForApp(list) {
  return {
    enabled: !!list.enabled && list.gifts.length > 0, version: list.version, currency: list.currency, max_count: list.max_count,
    gifts: list.gifts.filter((g) => !g.hidden).map(({ gift_id, name, icon_url, animation_url, category, price, currency }) => ({ gift_id, name, icon_url, animation_url, category, price, currency })),
  };
}
// What your app needs of a gift that was not sent (a TitliError): the code, the sentence to show (and the same
// sentence in Hindi, `user_message_hi`, which the SDKs show on a device set to Hindi), the new price
// when the price changed, and `refunded: true` when the answer said so (that answer is final). Nothing about your
// balance or your cost.
export function giftErrorForApp(e) {
  return { error: { code: e.code, user_message: e.userMessage, user_code: e.userCode,
    ...(e.error?.user_message_hi ? { user_message_hi: e.error.user_message_hi } : {}),
    ...(e.error?.legacy_code ? { legacy_code: e.error.legacy_code } : {}),
    ...(e.error?.refunded === true ? { refunded: true } : {}),
    ...(e.error?.price !== undefined && e.code === 'gift_price_changed' ? { price: e.error.price } : {}) } };
}

// True when a gift send was refused before anything was debited from your balance (a 4xx that names why), so you
// can give your user their money back at once. False for 429, 5xx and anything unknown: there the gift may still
// be delivered and billed, so keep the payment and repeat with the same client_request_id. An answer with
// `error.refunded === true` is the other case in which you give the money back.
// gift_idempotency_conflict is NOT a refusal to refund: that client_request_id belongs to an earlier gift, and that
// gift stands. Refuse it on your server before you charge (gifts-server.js: chargeUser).
const GIFT_REFUSALS = new Set(['gifts_disabled', 'gift_unavailable', 'gift_price_changed', 'gift_host_unavailable', 'gift_not_in_session',
  'insufficient_balance', 'invalid_request', 'invalid_client_request_id']);
export function giftRefusedBeforeDebit(e) {
  return e instanceof TitliError && e.status >= 400 && e.status < 500 && e.status !== 429 && GIFT_REFUSALS.has(e.code);
}

// ---- Webhook signature: Titli-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
export function verifyWebhook(rawBody, signatureHeader, secret, { toleranceSec = 300 } = {}) {
  const parts = Object.fromEntries(String(signatureHeader || '').split(',').map((kv) => kv.split('=').map((s) => s.trim())));
  const t = Number(parts.t);
  if (!t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) return false; // reject replays of old deliveries
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- Receipts: Ed25519 signature over canonical JSON (object keys sorted recursively, no whitespace)
export function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
export function verifyReceipt(receipt, signatureB64, publicKeyPem) {
  return crypto.verify(null, Buffer.from(canonical(receipt)), crypto.createPublicKey(publicKeyPem), Buffer.from(signatureB64, 'base64'));
}

// The Titli Astro API client, also at 'titli-video-sdk/astro'.
export { TitliAstro, TitliAstroError, newIdempotencyKey } from './astro.mjs';
