// Run: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../titli-call.js');

// What GET /v1/gifts answers. Your server should relay it WITHOUT cost / you_keep; the parser must cope either way.
const full = {
  enabled: true, reason: null, currency: 'INR', version: 'a1b2c3d4e5f60718',
  gifts: [
    { gift_id: 'g_rose', name: 'Rose', icon_url: 'https://cdn.example/rose.png', animation_url: 'https://cdn.example/rose.json', category: 'classic',
      cost: 60, price: 150, you_keep: 90, min_price: 100, max_price: 2000, price_source: 'own', price_needs_review: false, hidden: false, currency: 'INR' },
    { gift_id: 'g_car', name: 'Car', icon_url: null, animation_url: null, category: null, price: 999.5, hidden: true },
    { gift_id: 'g_rose', name: 'Duplicate', price: 1 },
    { name: 'No id' },
  ],
};
const relayed = { enabled: true, version: 'v2', currency: 'USD', gifts: [{ giftId: 'g_star', name: 'Star', iconUrl: 'https://cdn.example/star.png', price: '1.62' }] };

test('catalog: snake_case, extra keys ignored, duplicates and id-less rows dropped', () => {
  const c = T.parseGiftCatalog(JSON.stringify(full));
  assert.equal(c.enabled, true);
  assert.equal(c.version, 'a1b2c3d4e5f60718');
  assert.equal(c.gifts.length, 2);
  assert.deepEqual(c.gifts[0], { giftId: 'g_rose', name: 'Rose', iconUrl: 'https://cdn.example/rose.png', animationUrl: 'https://cdn.example/rose.json', category: 'classic', price: 150, currency: 'INR', hidden: false });
  assert.equal('cost' in c.gifts[0], false);
  assert.equal('you_keep' in c.gifts[0], false);
  assert.equal(c.gifts[1].hidden, true);
  assert.equal(c.gifts[1].currency, 'INR');
});

test('catalog: camelCase, without cost / you_keep, the short { enabled, version } and junk', () => {
  const c = T.parseGiftCatalog(relayed);
  assert.deepEqual(c.gifts[0], { giftId: 'g_star', name: 'Star', iconUrl: 'https://cdn.example/star.png', animationUrl: null, category: null, price: 1.62, currency: 'USD', hidden: false });
  assert.deepEqual(T.parseGiftCatalog({ enabled: true, version: 'x' }), { enabled: true, version: 'x', currency: null, maxCount: 99, gifts: [], hasList: false });
  assert.equal(T.parseGiftCatalog({ version: 'x', gifts: full.gifts }).enabled, false, 'no enabled key: off');
  assert.equal(T.parseGiftCatalog({ ...full, max_count: 20 }).maxCount, 20);
  assert.equal(T.parseGiftCatalog({ ...full, max_count: 0 }).maxCount, 99);
  assert.deepEqual(T.parseGiftCatalog(T.parseGiftCatalog(full)), T.parseGiftCatalog(full));
  assert.equal(T.parseGiftCatalog('not json'), null);
  assert.equal(T.parseGiftCatalog([]), null);
  assert.equal(T.parseGiftCatalog({ gifts: [] }).enabled, false);
});

test('controller: enabled, list, canSend', () => {
  const g = new T.TitliGifts();
  assert.equal(g.enabled, false);
  assert.equal(g.canSend, false);
  g.setCatalog(full);
  assert.equal(g.enabled, true);
  assert.deepEqual(g.list.map((x) => x.giftId), ['g_rose']);
  assert.equal(g.find('g_car').hidden, true);
  assert.equal(g.canSend, false); // no handler yet
  g.setSendHandler(async () => ({}));
  assert.equal(g.canSend, true);
  g.setCatalog({ enabled: false, gifts: full.gifts });
  assert.equal(g.canSend, false);
  g.setCatalog(null);
  assert.equal(g.catalog, null);
});

test('send: unique client_request_id, expected price, body, result passed through', async () => {
  const seen = [];
  const g = new T.TitliGifts();
  g.setCatalog(full);
  g.onSendGift = async (req) => { seen.push(req); return { id: 'send_1', status: 'sent' }; };
  const out = await g.send(g.list[0], 3);
  assert.deepEqual(out, { id: 'send_1', status: 'sent' });
  await g.send('g_rose');
  assert.match(seen[0].clientRequestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(seen[0].clientRequestId, seen[1].clientRequestId);
  assert.deepEqual(JSON.parse(JSON.stringify(seen[0])), { gift_id: 'g_rose', count: 3, client_request_id: seen[0].clientRequestId, expected_price: 150 });
  assert.deepEqual(T.giftRequestBody(seen[1]), { gift_id: 'g_rose', count: 1, client_request_id: seen[1].clientRequestId, expected_price: 150 });
  assert.equal(g.sending, false);
  assert.equal(g.lastError, null);
});

test('send: refuses bad input before calling the handler', async () => {
  let calls = 0;
  const g = new T.TitliGifts();
  await assert.rejects(g.send('g_rose'), (e) => e instanceof T.TitliGiftError && e.code === 'gifts_disabled');
  g.setCatalog(full);
  await assert.rejects(g.send('g_rose'), (e) => e.code === 'gifts_disabled');
  g.onSendGift = async () => { calls++; };
  await assert.rejects(g.send('nope'), (e) => e.code === 'gift_unavailable');
  for (const n of [0, 100, 1.5, NaN]) await assert.rejects(g.send('g_rose', n), (e) => e.code === 'invalid_request' && e.retryable === false);
  g.setCatalog({ ...full, max_count: 5 });
  assert.equal(g.maxCount, 5);
  await assert.rejects(g.send('g_rose', 6), (e) => e.code === 'invalid_request');
  assert.equal(calls, 0);
  await g.send('g_rose', 5);
  assert.equal(calls, 1);
});

test('brief: { enabled, version } never drops the list; isStale / applyBrief', () => {
  const g = new T.TitliGifts();
  const asked = [];
  g.on('reloadNeeded', (x) => asked.push(x));
  assert.equal(g.isStale({ enabled: true, version: 'v9' }), true, 'gifts are on and there is no list yet');
  assert.equal(g.isStale({ enabled: false, version: 'v9' }), false);
  g.setCatalog(full);
  g.onSendGift = async () => ({});
  assert.equal(g.isStale({ enabled: true, version: full.version }), false);
  assert.equal(g.applyBrief({ enabled: true, version: full.version }), false);
  assert.equal(g.list.length, 1);
  assert.equal(g.applyBrief({ enabled: false, version: full.version }), false);
  assert.equal(g.canSend, false, 'enabled follows the brief');
  assert.equal(g.catalog.gifts.length, 2, 'the list stays');
  assert.equal(g.applyBrief({ version: full.version }), false);
  assert.equal(g.enabled, false, 'no enabled key: off');
  assert.equal(asked.length, 0);
  assert.equal(g.isStale({ enabled: true, version: 'newer' }), true);
  g.setCatalog({ enabled: true, version: 'newer' }); // the short object through setCatalog behaves like applyBrief
  assert.equal(g.canSend, true);
  assert.equal(g.catalog.gifts.length, 2);
  assert.equal(g.version, full.version, 'the version of the list held, not of the brief');
  assert.equal(g.needsReload, true);
  assert.deepEqual(asked, [{ code: 'version_changed', giftId: null, price: null }]);
  g.setCatalog({ ...full, version: 'newer' });
  assert.equal(g.needsReload, false);
});

test('send: after the session ended it is refused locally with gift_not_in_session', async () => {
  let calls = 0;
  const g = new T.TitliGifts();
  g.setCatalog(full);
  g.onSendGift = async () => { calls++; return {}; };
  g._end();
  assert.equal(g.ended, true);
  assert.equal(g.canSend, false);
  const e = await g.send('g_rose').catch((x) => x);
  assert.equal(e.code, 'gift_not_in_session');
  assert.equal(e.retryable, false);
  assert.equal(calls, 0);
});

test('send: pending keeps the id until the outcome is known; refunded is final', async () => {
  const ids = [];
  let next = () => ({ id: 's1', status: 'pending' });
  const g = new T.TitliGifts();
  g.setCatalog(full);
  g.onSendGift = async (req) => { ids.push(req.clientRequestId); return next(); };
  await g.send('g_rose');
  assert.equal(g.pendingRequest.clientRequestId, ids[0]);
  await g.send('g_rose');
  assert.equal(ids[1], ids[0], 'pending: the same gift again repeats the same id');
  next = () => ({ id: 's1', status: 'sent', replay: true });
  await g.send('g_rose');
  assert.equal(ids[2], ids[0]);
  assert.equal(g.pendingRequest, null);
  await g.send('g_rose');
  assert.notEqual(ids[3], ids[0], 'confirmed: the next one is a new gift');

  next = () => ({ status: 'pending' });
  await g.send('g_rose');
  g.clearPending();
  await g.send('g_rose');
  assert.notEqual(ids[5], ids[4], 'clearPending: a new id');
  g._arrived('g_other');
  assert.ok(g.pendingRequest);
  g._arrived('g_rose');
  assert.equal(g.pendingRequest, null, 'the gift event of the local user settles it');

  // 503 without refunded: unknown, same id. 503 with refunded: final, new id. 429 and a bare 500: same id.
  next = () => { throw { error: { code: 'partner_unavailable' }, status: 503 }; };
  const e1 = await g.send('g_rose', 2).catch((x) => x);
  assert.equal(e1.code, 'partner_unavailable');
  assert.equal(e1.retryable, true);
  next = () => { throw { error: { code: 'partner_unavailable', refunded: true }, status: 503 }; };
  const e2 = await g.send('g_rose', 2).catch((x) => x);
  assert.equal(e2.request.clientRequestId, e1.request.clientRequestId);
  assert.equal(e2.refunded, true);
  assert.equal(e2.retryable, false);
  next = () => { throw { error: { code: 'rate_limited' }, status: 429 }; };
  const e3 = await g.send('g_rose', 2).catch((x) => x);
  assert.notEqual(e3.request.clientRequestId, e2.request.clientRequestId, 'after refunded: a new id');
  next = () => { throw { error: { code: 'internal_error' }, status: 500 }; };
  const e4 = await g.send('g_rose', 2).catch((x) => x);
  assert.equal(e4.request.clientRequestId, e3.request.clientRequestId);
  assert.equal(e4.retryable, true);
  assert.equal(T.TitliGiftError.from({ error: { code: 'rate_limited', refunded: true }, status: 429 }).retryable, false);
});

test('send: a failure without an answer reuses the id; a refusal does not', async () => {
  const ids = [];
  let mode = 'network';
  const g = new T.TitliGifts();
  g.setCatalog(full);
  g.onSendGift = async (req) => {
    ids.push(req.clientRequestId);
    if (mode === 'network') throw new TypeError('fetch failed');
    if (mode === 'refused') throw { error: { code: 'gift_host_unavailable', error_code: 'GIFT_HOST_UNAVAILABLE', user_code: 'GF-410', user_message: 'This gift could not be sent. Please try again later. (code GF-410)', refunded: true }, status: 409 };
    return { ok: true };
  };
  const e1 = await g.send('g_rose', 2).catch((e) => e);
  assert.equal(e1.code, 'unknown');
  assert.equal(e1.retryable, true);
  assert.equal(e1.request.clientRequestId, ids[0]);
  assert.equal(g.lastError, e1);
  mode = 'refused';
  const e2 = await g.send('g_rose', 2).catch((e) => e);
  assert.equal(ids[1], ids[0], 'same gift and count after a retryable failure: same id');
  assert.equal(e2.code, 'gift_host_unavailable');
  assert.equal(e2.retryable, false);
  assert.equal(e2.status, 409);
  assert.equal(e2.refunded, true);
  assert.equal(e2.userCode, 'GF-410');
  assert.equal(e2.userMessage, 'This gift could not be sent. Please try again later. (code GF-410)');
  mode = 'ok';
  await g.send('g_rose', 2);
  assert.notEqual(ids[2], ids[1], 'after a refusal: a new id');
  mode = 'network';
  await g.send('g_rose', 2).catch(() => {});
  await g.send('g_rose', 1).catch(() => {});
  assert.notEqual(ids[4], ids[3], 'another count is another gift: a new id');
  await g.send('g_rose', 1, { clientRequestId: 'my-own-id' }).catch(() => {});
  assert.equal(ids[5], 'my-own-id');
});

test('errors: codes, older names, upper-case catalogue codes, price change', () => {
  assert.equal(T.giftErrorCode('insufficient_balance'), 'insufficient_balance');
  assert.equal(T.giftErrorCode('balance_zero'), 'insufficient_balance');
  assert.equal(T.giftErrorCode('VENDOR_BALANCE_INSUFFICIENT'), 'insufficient_balance');
  assert.equal(T.giftErrorCode('not_viewer'), 'gift_not_in_session');
  assert.equal(T.giftErrorCode('idempotency_conflict'), 'gift_idempotency_conflict');
  assert.equal(T.giftErrorCode('GIFT_PRICE_CHANGED'), 'gift_price_changed');
  assert.equal(T.giftErrorCode('partner_unavailable'), 'partner_unavailable');
  assert.equal(T.giftErrorCode('service_unavailable'), 'partner_unavailable');
  assert.equal(T.giftErrorCode('SERVICE_UNAVAILABLE'), 'partner_unavailable');
  assert.equal(T.TitliGiftError.from({ error: { code: 'insufficient_balance', legacy_code: 'balance_zero' } }).legacyCode, 'balance_zero');
  assert.equal(T.giftErrorCode('something_new'), 'unknown');
  for (const c of T.GIFT_ERROR_CODES) assert.equal(T.giftErrorCode(c), c);

  const changed = T.TitliGiftError.from({ code: 'gift_price_changed', message: 'The price of this gift has changed.', user_message: 'The price of this gift has changed. Please check it and try again.', price: 180 });
  assert.equal(changed.code, 'gift_price_changed');
  assert.equal(changed.price, 180);
  assert.equal(changed.retryable, false);
  assert.equal(T.TitliGiftError.from({ error: { code: 'weird', error_code: 'GIFTS_DISABLED' } }).code, 'gifts_disabled');
  assert.equal(T.TitliGiftError.from({ error: { code: 'rate_limited' }, status: 429 }).retryable, true);
  assert.equal(T.TitliGiftError.from('boom').code, 'unknown');
  assert.equal(T.TitliGiftError.from(undefined).code, 'unknown');
  assert.ok(changed instanceof Error);
});

test('send: needsReload after gift_unavailable / gift_price_changed, cleared by a new list', async () => {
  const g = new T.TitliGifts();
  g.setCatalog(full);
  g.onSendGift = async () => { throw { error: { code: 'gift_unavailable' } }; };
  await g.send('g_rose').catch(() => {});
  assert.equal(g.needsReload, true);
  g.setCatalog(full);
  assert.equal(g.needsReload, false);
  const asked = [];
  g.on('reloadNeeded', (x) => asked.push(x));
  g.onSendGift = async () => { throw { error: { code: 'gift_price_changed', price: 180 }, status: 409 }; };
  const e = await g.send('g_rose').catch((x) => x);
  assert.equal(e.retryable, false);
  assert.deepEqual(asked, [{ code: 'gift_price_changed', giftId: 'g_rose', price: 180 }]);
  assert.equal(g.find('g_rose').price, 180, 'the new price of the answer is shown');
  let seen = null;
  g.onSendGift = async (req) => { seen = req; return {}; };
  await g.send('g_rose');
  assert.equal(seen.expectedPrice, 180);
  assert.notEqual(seen.clientRequestId, e.request.clientRequestId);
});

test('live events: the wire format is snake_case; camelCase still reads', () => {
  const wire = { type: 'gift', id: 'send_1', at: '2026-11-28T10:00:00.000Z', from: { role: 'partner', end_user_id: 'user_123' },
    gift: { gift_id: 'g_rose', name: 'Rose', icon_url: 'https://cdn.example/rose.png', animation_url: 'https://cdn.example/rose.json', count: 3 } };
  const e = T.parseLiveEvent(JSON.stringify(wire));
  assert.deepEqual(e.from, { name: '', role: 'partner', endUserId: 'user_123' });
  assert.equal(e.gift.giftId, 'g_rose');
  assert.equal(e.gift.iconUrl, 'https://cdn.example/rose.png');
  assert.equal(e.gift.animationUrl, 'https://cdn.example/rose.json');
  assert.equal(e.gift.count, 3);
  const camel = T.parseLiveEvent(new TextEncoder().encode(JSON.stringify({ type: 'gift', from: 'Asha', gift: { giftId: 'g_x', iconUrl: 'https://x/y.png' } })));
  assert.equal(camel.gift.giftId, 'g_x');
  assert.equal(camel.gift.count, 1);
  assert.equal(T.parseLiveEvent('{"type":"viewers","count":41}').viewers, 41);
  assert.equal(T.parseLiveEvent('{"type":"viewers","viewers":7}').viewers, 7);
  assert.equal(T.parseLiveEvent('{"type":"gift"}'), null);
  assert.equal('coins' in T.parseLiveEvent(JSON.stringify({ ...wire, gift: { ...wire.gift, coins: 50 } })).gift, false, 'coins is not read');
  assert.equal(T.endUserOfIdentity('eu_user_123'), 'user_123');
  assert.equal(T.endUserOfIdentity('lv_0123456789ab_user_123'), 'user_123');
  assert.equal(T.endUserOfIdentity('ls_host'), null);
});

test('price labels', () => {
  assert.equal(T.formatGiftPrice(150, 'INR'), '₹150');
  assert.equal(T.formatGiftPrice(12.5, 'INR'), '₹12.5');
  assert.equal(T.formatGiftPrice(1.62, 'USD'), '$1.62');
  assert.equal(T.formatGiftPrice(0.6486, 'USD'), '$0.6486');
  assert.equal(T.formatGiftPrice(0.010811, 'USD'), '$0.010811');
  assert.equal(T.formatGiftPrice(2, 'USD'), '$2.00');
  assert.equal(T.formatGiftPrice(1.5, 'USD'), '$1.50');
  assert.equal(T.formatGiftPrice(12.3456, 'INR'), '₹12.3456');
  assert.equal(T.formatGiftPrice(12, 'EUR'), '12 EUR');
});

// A call (not viewer mode) must hand the `gift` data message to onLiveEvent, with the art of the list when missing.
test('session: a gift data message reaches onLiveEvent in a 1:1 call', async () => {
  const handlers = {};
  class Room {
    constructor() { this.name = 'lh_test'; this.remoteParticipants = new Map(); this.localParticipant = { setMicrophoneEnabled: async () => {}, setCameraEnabled: async () => {} }; }
    on(ev, fn) { handlers[ev] = fn; return this; }
    async connect() {}
    async disconnect() {}
  }
  const LK = { Room, RoomEvent: { TrackSubscribed: 'ts', TrackUnsubscribed: 'tu', ParticipantConnected: 'pc', ParticipantDisconnected: 'pd', Disconnected: 'dc', DataReceived: 'data' }, Track: { Kind: { Audio: 'audio', Video: 'video' } }, DisconnectReason: {} };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = `${b64({ alg: 'HS256' })}.${b64({ sub: 'eu_user_123', video: { room: 'lh_test', canPublish: true } })}.sig`;
  const events = [];
  const session = await T.join('wss://example.invalid', token, { livekit: LK, onLiveEvent: (e) => events.push(e), giftCatalog: full, onSendGift: async () => ({}) });
  assert.equal(session.isViewer, false);
  assert.equal(session.gifts.canSend, true);
  const send = (o, topic = T.LIVE_TOPIC) => handlers.data(new TextEncoder().encode(JSON.stringify(o)), null, null, topic);
  send({ type: 'gift', id: 's1', from: { role: 'partner', end_user_id: 'user_123' }, gift: { gift_id: 'g_rose', name: 'Rose', count: 2 } });
  send({ type: 'ended', reason: 'host_ended' });           // viewer-only event: not for a call
  send({ type: 'gift', gift: { gift_id: 'g_rose' } }, 'other.topic');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'gift');
  assert.equal(events[0].gift.animationUrl, 'https://cdn.example/rose.json'); // filled from the list
  assert.equal(session.state.liveEnd, null);
  assert.equal(session.endUserId, 'user_123');
  await session.leave();
  assert.equal(session.gifts.canSend, false);
  await assert.rejects(session.gifts.send('g_rose'), (e) => e.code === 'gift_not_in_session');
});

// The gift button and sheet, against a very small stand-in for the DOM (no browser needed).
test('ui: button and sheet only while gifts can be sent; send closes the sheet; errors show the user message', async () => {
  class El {
    constructor(tag) { this.tagName = tag; this.childNodes = []; this.parentNode = null; this.attrs = {}; this.style = {}; this.listeners = {}; this.hidden = false; this.className = ''; this._text = ''; }
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; }
    prepend(c) { c.parentNode = this; this.childNodes.unshift(c); }
    removeChild(c) { this.childNodes = this.childNodes.filter((x) => x !== c); c.parentNode = null; return c; }
    replaceChild(n, o) { const i = this.childNodes.indexOf(o); this.childNodes[i] = n; n.parentNode = this; o.parentNode = null; }
    get firstChild() { return this.childNodes[0] || null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    click() { (this.listeners.click || []).forEach((f) => f({})); }
    focus() {}
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    querySelectorAll() { return []; }
    set textContent(v) { this._text = String(v); this.childNodes.forEach((c) => { c.parentNode = null; }); this.childNodes = []; }
    get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join(''); }
    find(cls) { const out = []; const walk = (n) => { if (n.className === cls) out.push(n); n.childNodes.forEach(walk); }; walk(this); return out; }
  }
  const head = new El('head');
  global.document = { head, body: new El('body'), createElement: (t) => new El(t), getElementById: () => null, createTextNode: (t) => { const n = new El('#text'); n._text = t; return n; }, querySelector: () => null };
  global.getComputedStyle = () => ({ position: 'static' });
  try {
    const handlers = {};
    class Room {
      constructor() { this.name = 'lh_test'; this.remoteParticipants = new Map(); this.localParticipant = { setMicrophoneEnabled: async () => {}, setCameraEnabled: async () => {} }; }
      on(ev, fn) { handlers[ev] = fn; return this; }
      async connect() {}
      async disconnect() {}
    }
    const LK = { Room, RoomEvent: { TrackSubscribed: 'ts', TrackUnsubscribed: 'tu', ParticipantConnected: 'pc', ParticipantDisconnected: 'pd', Disconnected: 'dc', DataReceived: 'data' }, Track: { Kind: { Audio: 'audio', Video: 'video' } }, DisconnectReason: {} };
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = `${b64({ alg: 'HS256' })}.${b64({ sub: 'eu_user_123', video: { canPublish: true } })}.sig`;
    const stage = new El('div');
    const sent = [];
    let fail = null;
    const session = await T.join('wss://example.invalid', token, { livekit: LK, container: stage });
    assert.equal(stage.find('tvl-gl').length, 0, 'no list, no handler: nothing is added to the container');
    session.gifts.setCatalog(full);
    assert.equal(stage.find('tvl-gl').length, 0, 'a list without a send function: still nothing');
    session.gifts.setSendHandler(async (req) => { if (fail) throw fail; sent.push(req); return {}; });
    const btn = stage.find('tvl-gbtn')[0];
    const sheet = stage.find('tvl-gsheet')[0];
    assert.ok(btn && !btn.hidden);
    assert.equal(stage.style.position, 'relative');
    assert.equal(sheet.hidden, true);
    btn.click();
    assert.equal(sheet.hidden, false);
    assert.equal(stage.find('tvl-gift').length, 1, 'the hidden gift is not shown');
    assert.equal(stage.find('tvl-gprice')[0].textContent, '₹150');
    const [minus, plus] = stage.find('tvl-gstep');
    plus.click();
    assert.equal(stage.find('tvl-gcount')[0].textContent, '2');
    const sendBtn = stage.find('tvl-gsend')[0];
    assert.equal(sendBtn.textContent, 'Send · ₹300');
    assert.equal(minus.disabled, false);
    sendBtn.click();
    assert.equal(sendBtn.disabled, true);
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].count, 2);
    assert.equal(sheet.hidden, true, 'closed after a send');

    fail = { error: { code: 'insufficient_balance', user_message: 'Calls are paused right now. Please try again later. (code VB-402)' } };
    btn.click();
    stage.find('tvl-gsend')[0].click();
    await new Promise((r) => setImmediate(r));
    assert.equal(sheet.hidden, false);
    assert.equal(stage.find('tvl-gerr')[0].textContent, 'Calls are paused right now. Please try again later. (code VB-402)');
    fail = new Error('offline');
    stage.find('tvl-gsend')[0].click();
    await new Promise((r) => setImmediate(r));
    assert.equal(stage.find('tvl-gerr')[0].textContent, T.DEFAULT_STRINGS.giftFailed);

    handlers.data(new TextEncoder().encode(JSON.stringify({ type: 'gift', from: { role: 'partner', end_user_id: 'user_123' }, gift: { gift_id: 'g_rose', name: 'Rose', count: 2 } })), null, null, T.LIVE_TOPIC);
    assert.equal(stage.find('tvl-toast')[0].textContent, '🎁 You sent 2 x Rose');

    // A price change: the sheet shows the new price of the answer, and the app is asked to fetch the list again.
    const asked = [];
    session.gifts.on('reloadNeeded', (x) => asked.push(x));
    fail = { error: { code: 'gift_price_changed', price: 180, user_message: 'The price of this gift has changed. Please check it and try again.' }, status: 409 };
    stage.find('tvl-gsend')[0].click();
    await new Promise((r) => setImmediate(r));
    assert.equal(stage.find('tvl-gprice')[0].textContent, '₹180');
    assert.equal(stage.find('tvl-gsend')[0].textContent, 'Send · ₹180');
    assert.equal(asked.length, 1);
    session.gifts.setCatalog({ ...full, max_count: 2 });
    stage.find('tvl-gstep')[1].click();
    stage.find('tvl-gstep')[1].click();
    assert.equal(stage.find('tvl-gcount')[0].textContent, '2', 'the stepper stops at max_count');

    session.gifts.setCatalog({ enabled: false });
    assert.equal(session.gifts.catalog.gifts.length, 2, 'the short object keeps the list');
    assert.equal(btn.hidden, true, 'gifts switched off: the button goes away');
    assert.equal(sheet.hidden, true);
    await session.leave();
    assert.equal(stage.find('tvl-gl').length, 0);
  } finally {
    delete global.document;
    delete global.getComputedStyle;
  }
});

// In a live stream the feed carries `from.end_user_id` for every user of your account: only the local one is "You".
test('viewer: "You sent" only for the local end user', async () => {
  const handlers = {};
  class Room {
    constructor() { this.name = 'ls_test'; this.remoteParticipants = new Map(); this.canPlaybackAudio = true; }
    on(ev, fn) { handlers[ev] = fn; return this; }
    async connect() {}
    async disconnect() {}
    async startAudio() {}
  }
  const LK = { Room, RoomEvent: { TrackSubscribed: 'ts', TrackUnsubscribed: 'tu', ParticipantConnected: 'pc', ParticipantDisconnected: 'pd', Disconnected: 'dc', DataReceived: 'data' }, Track: { Kind: { Audio: 'audio', Video: 'video' } }, DisconnectReason: {} };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = `${b64({ alg: 'HS256' })}.${b64({ sub: 'lv_0123456789ab_user_123', video: { canPublish: false } })}.sig`;
  const session = await T.join('wss://example.invalid', token, { livekit: LK });
  assert.equal(session.isViewer, true);
  assert.equal(session.endUserId, 'user_123');
  const ev = (from) => ({ type: 'gift', from, gift: { giftId: 'g_rose', name: 'Rose', count: 1 } });
  assert.equal(session._isOwn(ev({ name: '', role: 'partner', endUserId: 'user_123' })), true);
  assert.equal(session._isOwn(ev({ name: '', role: 'partner', endUserId: 'user_999' })), false);
  assert.equal(session._isOwn(ev({ name: 'Asha', role: null, endUserId: null })), false);
  await session.leave();
});

test('errors: the Hindi sentence for a Hindi page, the English one otherwise', () => {
  const e = T.TitliGiftError.from({ status: 409, error: { code: 'gift_host_unavailable', user_message: 'This gift could not be sent.', user_message_hi: 'यह गिफ्ट नहीं भेजा जा सका।' } });
  assert.equal(e.userMessageHi, 'यह गिफ्ट नहीं भेजा जा सका।');
  assert.equal(e.userMessageFor('hi-IN'), 'यह गिफ्ट नहीं भेजा जा सका।');
  assert.equal(e.userMessageFor('en-IN'), 'This gift could not be sent.');
  assert.equal(e.userMessageFor('hindi'), 'This gift could not be sent.');
  assert.equal(T.TitliGiftError.from({ error: { code: 'gift_unavailable', user_message: 'Gone.' } }).userMessageFor('hi'), 'Gone.');
  assert.equal(T.TitliGiftError.from(new Error('x')).userMessageFor('hi'), null);
});
