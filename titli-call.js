/*!
 * Titli Video SDK, browser helper (no build step, no dependencies besides livekit-client).
 *
 *   <script src="https://cdn.jsdelivr.net/npm/livekit-client@2.15.6/dist/livekit-client.umd.js"></script>
 *   <script src="titli-call.js"></script>
 *   const session = await TitliCall.join(livekitUrl, token, { container: '#stage', onLiveEvent: (e) => console.log(e) });
 *
 * Viewer mode (Live Streamers Pool) is picked automatically for a subscribe-only viewer token
 * (LiveKit grant video.canPublish === false, from POST /v1/live-streams/:ref/join) or with { mode: 'viewer' }:
 * nothing is published, no camera/microphone prompt, no self view. The host's relayed video (participant `ls_host`)
 * fills the container with a Titli watermark, chat lines, gift toasts, a host-away banner, the viewer count,
 * a leave button and the end message.
 *
 * Call mode connects, turns on the microphone and (when the token allows it) the camera, exactly like
 * the browser join example (index.html).
 *
 * Gifts (calls with Titli hosts and live streams): give the session the gift list YOUR server relays
 * (`giftCatalog`) and a function that asks YOUR server to send (`onSendGift`); `session.gifts` then holds the list,
 * `session.gifts.send(gift, count)` sends with a unique `client_request_id`, and a gift button with a small sheet
 * appears in the container. This file never holds your API key. Reference: https://videosdk.titliapp.com/docs/gifts.
 *
 * Quick mode (App Key, no backend): `TitliVideo` creates and joins calls with only the publishable App Key.
 *
 *   TitliVideo.init({ appKey: 'tak_...', userId: 'user-42', userName: 'Asha' });
 *   const session = await TitliVideo.startCall({ type: 'video', container: '#stage' });
 *   console.log(session.callId);  // share it; the other person calls TitliVideo.joinCall(callId, { container })
 *
 * The App Key is not a secret: it only reaches the /v1/client/* routes, is bound to your web origin and is fenced by
 * the project's caps. Secure mode (tokens your server mints, `TitliCall.join(url, token)`) keeps working unchanged.
 *
 * Works as a classic <script> (globals `TitliCall`, `TitliVideo`, `TitliVideoError`) or CommonJS
 * (`require('./titli-call.js')` returns TitliCall, with `.TitliVideo` and `.TitliVideoError`).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    var api = factory();
    root.TitliCall = api;
    root.TitliVideo = api.TitliVideo;
    root.TitliVideoError = api.TitliVideoError;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var LIVE_TOPIC = 'titli.live';
  var LIVE_HOST_IDENTITY = 'ls_host';
  var LIVE_END_LEAVE_MS = 3000;
  var CHAT_KEEP = 50;
  var CHAT_LINES = 5;
  var GIFT_TOAST_MS = 4000;
  var GIFT_MAX_COUNT = 99;
  var VERSION = '0.2.0';

  var DEFAULT_STRINGS = {
    live: 'LIVE',
    watermark: 'Titli',
    waitingForHost: 'Waiting for the live…',
    hostAway: 'The host stepped away. She will be back soon.',
    viewers: function (n) { return n === 1 ? '1 watching' : n + ' watching'; },
    giftSent: function (name, count, gift) { return (name || 'Someone') + ' sent ' + count + ' x ' + (gift || 'Gift'); },
    ended: 'The live has ended',
    kicked: 'You were removed from this live',
    leave: 'Leave',
    tapForSound: 'Tap to turn on sound',
    gifts: 'Gifts',
    giftSentByYou: function (count, gift) { return 'You sent ' + count + ' x ' + (gift || 'Gift'); },
    sendGift: 'Send',
    sendingGift: 'Sending…',
    giftFailed: 'This gift could not be sent. Please try again.',
    giftCount: 'How many',
    giftFewer: 'One less',
    giftMore: 'One more',
    close: 'Close',
  };

  // ---------------------------------------------------------------- token + data parsing

  function utf8(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(bytes);
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return decodeURIComponent(escape(s));
  }

  function base64UrlDecode(input) {
    var s = String(input).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = typeof atob === 'function' ? atob(s) : Buffer.from(s, 'base64').toString('binary');
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return utf8(bytes);
  }

  /** Reads the join token (no signature check; the media server verifies it). Throws when it is not a JWT. */
  function parseToken(token) {
    var parts = String(token || '').trim().split('.');
    if (parts.length !== 3) throw new Error('not a JWT');
    var p = JSON.parse(base64UrlDecode(parts[1]));
    var v = p && typeof p.video === 'object' && p.video ? p.video : {};
    var sources = Array.isArray(v.canPublishSources) ? v.canPublishSources : null;
    return {
      identity: String(p.sub || ''),
      name: String(p.name || p.sub || ''),
      canPublish: v.canPublish !== false,
      canPublishData: v.canPublishData !== false,
      canPublishCamera: sources ? sources.some(function (x) { return String(x).toLowerCase() === 'camera'; }) : v.canPublish !== false,
      room: typeof v.room === 'string' ? v.room : null,
      expiresAt: typeof p.exp === 'number' ? p.exp : null,
    };
  }

  /** True for a subscribe-only viewer token (video.canPublish === false). False for anything that is not a JWT. */
  function isViewerToken(token) {
    try { return !parseToken(token).canPublish; } catch (e) { return false; }
  }

  function str(v) { return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : ''; }
  function num(v, d) { var n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN; return isFinite(n) ? n : d; }
  function at(v) { return typeof v === 'string' || typeof v === 'number' ? v : null; }
  function sender(v) {
    if (typeof v === 'string') return { name: v, role: null, endUserId: null };
    if (v && typeof v === 'object') {
      var eu = v.end_user_id != null ? v.end_user_id : v.endUserId;
      return { name: str(v.name), role: typeof v.role === 'string' ? v.role : null, endUserId: str(eu) || null };
    }
    return { name: '', role: null, endUserId: null };
  }
  function link(v) { return typeof v === 'string' && v ? v : null; }
  function pick(o, snake, camel) { return o[snake] != null ? o[snake] : o[camel]; }

  /**
   * Parses one `titli.live` data message (string or bytes). Returns null for malformed JSON or an unknown type.
   * Events: chat {id, at, from:{name, role, endUserId}, text};
   * gift {id, at, from, gift:{giftId, name, iconUrl, animationUrl, count}};
   * host_away; host_back; viewers {viewers}; ended {reason}; kicked {reason}.
   * The wire format is snake_case (`gift_id`, `icon_url`, `animation_url`, `end_user_id`); camelCase is read too.
   */
  function parseLiveEvent(data) {
    var o;
    try {
      o = JSON.parse(typeof data === 'string' ? data : utf8(data));
    } catch (e) {
      return null;
    }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    switch (o.type) {
      case 'chat': {
        var text = str(o.text);
        if (!text) return null;
        return { type: 'chat', id: str(o.id), at: at(o.at), from: sender(o.from), text: text };
      }
      case 'gift': {
        var g = o.gift && typeof o.gift === 'object' ? o.gift : null;
        if (!g) return null;
        return {
          type: 'gift', id: o.id == null ? null : str(o.id), at: at(o.at), from: sender(o.from),
          gift: {
            giftId: str(pick(g, 'gift_id', 'giftId')), name: str(g.name),
            iconUrl: link(pick(g, 'icon_url', 'iconUrl')),
            animationUrl: link(pick(g, 'animation_url', 'animationUrl')),
            count: Math.max(1, num(g.count, 1)),
          },
        };
      }
      case 'host_away':
      case 'host_back':
        return { type: o.type };
      case 'viewers':
        return { type: 'viewers', viewers: Math.max(0, num(o.count != null ? o.count : o.viewers, 0)) };
      case 'ended':
      case 'kicked':
        // end_code / user_code / user_message: the public code for the reason and a neutral sentence for the viewer.
        return { type: o.type, reason: typeof o.reason === 'string' ? o.reason : null, endCode: typeof o.end_code === 'string' ? o.end_code : null,
          userCode: typeof o.user_code === 'string' ? o.user_code : null, userMessage: typeof o.user_message === 'string' ? o.user_message.slice(0, 300) : null };
      default:
        return null;
    }
  }

  // ---------------------------------------------------------------- tiny emitter

  function Emitter() { this._l = {}; }
  Emitter.prototype.on = function (type, fn) {
    var self = this;
    (this._l[type] = this._l[type] || []).push(fn);
    return function () { self.off(type, fn); };
  };
  Emitter.prototype.off = function (type, fn) {
    var a = this._l[type];
    if (a) this._l[type] = a.filter(function (f) { return f !== fn; });
  };
  Emitter.prototype.emit = function (type, arg) {
    (this._l[type] || []).slice().forEach(function (f) {
      try { f(arg); } catch (e) { console.warn('[titli] listener threw', e); }
    });
  };

  // ---------------------------------------------------------------- gifts (list, send, errors)
  //
  // The gift list and the send both go through YOUR server (it holds the API key): GET /v1/gifts, and
  // POST /v1/live-hosts/calls/:call_id/gifts or POST /v1/live-streams/:stream_ref/gifts. This file only keeps the
  // list your server relays, builds the request (with a unique client_request_id) and calls your function.

  /** Every `code` a TitliGiftError can carry. `unknown` = no answer from your server, or an answer we do not know. */
  var GIFT_ERROR_CODES = [
    'insufficient_balance', 'gifts_disabled', 'gift_unavailable', 'gift_price_changed', 'gift_price_below_cost',
    'gift_host_unavailable', 'gift_idempotency_conflict', 'gift_not_in_session', 'rate_limited', 'partner_unavailable',
    'invalid_request', 'unknown',
  ];
  // Older names of the same answers (`error.legacy_code`), and the upper-case `error.error_code` that differs.
  var GIFT_CODE_ALIASES = {
    balance_zero: 'insufficient_balance', payment_required: 'insufficient_balance', vendor_balance_insufficient: 'insufficient_balance',
    not_viewer: 'gift_not_in_session', idempotency_conflict: 'gift_idempotency_conflict',
    // `service_unavailable` is the older name of `partner_unavailable` (what the API answers on a 503).
    service_unavailable: 'partner_unavailable', invalid_client_request_id: 'invalid_request',
  };

  /** Maps `error.code` (or `error.error_code`, or an older name) to one of GIFT_ERROR_CODES. */
  function giftErrorCode(v) {
    var c = String(v == null ? '' : v).toLowerCase();
    c = GIFT_CODE_ALIASES[c] || c;
    return GIFT_ERROR_CODES.indexOf(c) >= 0 ? c : 'unknown';
  }

  /**
   * One gift as your app shows it: { giftId, name, iconUrl, animationUrl, category, price, currency, hidden }.
   * `price` is YOUR price for one gift. Reads snake_case (the API's) or camelCase keys; anything else in the
   * object is ignored. Returns null without a gift id.
   */
  function parseGift(o, fallbackCurrency) {
    if (!o || typeof o !== 'object') return null;
    var id = str(pick(o, 'gift_id', 'giftId'));
    if (!id) return null;
    return {
      giftId: id,
      name: str(o.name) || id,
      iconUrl: link(pick(o, 'icon_url', 'iconUrl')),
      animationUrl: link(pick(o, 'animation_url', 'animationUrl')),
      category: str(o.category) || null,
      price: Math.max(0, num(o.price, 0)),
      currency: str(o.currency) || fallbackCurrency || 'INR',
      hidden: o.hidden === true,
    };
  }

  /**
   * Parses the gift list your server relays from GET /v1/gifts: { enabled, version, currency, gifts: [...] }
   * (a JSON string or an object; `data` is read as the list too). Also takes the short { enabled, version } that
   * call-create and stream-join answers carry. Returns { enabled, version, currency, maxCount, gifts, hasList } or
   * null. `enabled` is false when the key is missing. `maxCount` is `max_count` (most gifts in one send; 99 when the
   * list does not say). `hasList` is false for the short object, which has no `gifts` array.
   */
  function parseGiftCatalog(json) {
    var o = json;
    if (typeof o === 'string') { try { o = JSON.parse(o); } catch (e) { return null; } }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    var currency = str(o.currency) || null;
    var hasList = Array.isArray(o.gifts) || Array.isArray(o.data);
    var list = Array.isArray(o.gifts) ? o.gifts : Array.isArray(o.data) ? o.data : [];
    var max = Math.floor(num(pick(o, 'max_count', 'maxCount'), NaN));
    var seen = {}, gifts = [];
    list.forEach(function (x) {
      var g = parseGift(x, currency);
      if (g && !seen['$' + g.giftId]) { seen['$' + g.giftId] = true; gifts.push(g); }
    });
    return { enabled: o.enabled === true, version: str(o.version) || null, currency: currency,
      maxCount: max >= 1 ? max : GIFT_MAX_COUNT, gifts: gifts, hasList: hasList };
  }

  /**
   * A price for a label. INR: up to 4 decimals without trailing zeros ("₹150", "₹12.5"). USD: 2 to 6 decimals
   * ("$1.62", "$2.00", "$0.010811"). Anything else: "12 EUR".
   */
  function formatGiftPrice(price, currency) {
    var cur = String(currency || 'INR').toUpperCase();
    var n = num(price, 0);
    var text;
    if (cur === 'USD') {
      text = n.toFixed(6).replace(/0+$/, '');
      var dec = text.length - text.indexOf('.') - 1;
      while (dec++ < 2) text += '0';
    } else text = String(Number(n.toFixed(cur === 'INR' ? 4 : 2)));
    if (cur === 'INR') return '₹' + text;
    if (cur === 'USD') return '$' + text;
    return text + ' ' + cur;
  }

  /** A new unique id for one gift (UUID v4). The same id must be sent again when the same gift is retried. */
  function newClientRequestId() {
    var c = typeof crypto !== 'undefined' ? crypto : null;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    var b = new Uint8Array(16), i;
    if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
    else for (i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var h = '';
    for (i = 0; i < 16; i++) h += (b[i] < 16 ? '0' : '') + b[i].toString(16) + (i === 3 || i === 5 || i === 7 || i === 9 ? '-' : '');
    return h;
  }

  /** The body your app posts to YOUR server for one send: { gift_id, count, client_request_id, expected_price }. */
  function giftRequestBody(req) {
    return { gift_id: req.giftId, count: req.count, client_request_id: req.clientRequestId, expected_price: req.expectedPrice };
  }

  /**
   * A gift that was not sent.
   *   code          one of GIFT_ERROR_CODES
   *   rawCode       the code exactly as your server relayed it
   *   userMessage   `error.user_message` when your server relayed it: a neutral sentence you can show as is
   *   userMessageHi `error.user_message_hi`: the same sentence in Hindi, when your server relayed it.
   *                 `userMessageFor(language)` picks the Hindi one for a language tag that starts with "hi"
   *   userCode      `error.user_code`: the short code a user can read out to support
   *   status        HTTP status, when known
   *   price         the new price of one gift (code gift_price_changed)
   *   legacyCode    `error.legacy_code` when your server relayed it (the older name of the same answer)
   *   refunded      true when the answer said `refunded: true`: the gift was not delivered and nothing stays charged.
   *                 Such an answer is final: the next try is a new gift with a new clientRequestId
   *   request       the request that failed ({ giftId, count, clientRequestId, expectedPrice })
   *   retryable     true when the outcome is not known, so the same request must be sent again with the SAME
   *                 clientRequestId: no answer came, you were asked to slow down (429), or the server could not say
   *                 (5xx, `partner_unavailable`). Always false with `refunded: true`. Any other answer is final.
   */
  function TitliGiftError(code, message, extra) {
    extra = extra || {};
    this.name = 'TitliGiftError';
    this.code = giftErrorCode(code);
    this.rawCode = extra.rawCode != null ? String(extra.rawCode) : String(code || 'unknown');
    this.message = message || this.code;
    this.userMessage = extra.userMessage || null;
    this.userMessageHi = extra.userMessageHi || null;
    this.userCode = extra.userCode || null;
    this.status = typeof extra.status === 'number' ? extra.status : null;
    this.price = typeof extra.price === 'number' ? extra.price : null;
    this.legacyCode = extra.legacyCode ? String(extra.legacyCode) : null;
    this.refunded = extra.refunded === true;
    this.request = extra.request || null;
    this.retryable = !this.refunded && extra.local !== true && (this.code === 'unknown' || this.code === 'rate_limited'
      || this.code === 'partner_unavailable' || (this.status != null && this.status >= 500));
    this.stack = new Error(this.message).stack;
  }
  TitliGiftError.prototype = Object.create(Error.prototype);
  TitliGiftError.prototype.constructor = TitliGiftError;
  /**
   * The sentence to show your user in `language` (a tag such as "hi" or "hi-IN"; default: the page's language):
   * `userMessageHi` for Hindi when there is one, else `userMessage`. Null when your server relayed neither.
   */
  TitliGiftError.prototype.userMessageFor = function (language) {
    var lang = String(language == null ? pageLanguage() : language).toLowerCase();
    return (/^hi(-|_|$)/.test(lang) && this.userMessageHi) || this.userMessage || null;
  };
  // The language of the page (<html lang>), else the browser's.
  function pageLanguage() {
    var d = typeof document !== 'undefined' && document.documentElement ? document.documentElement.lang : '';
    return d || (typeof navigator !== 'undefined' && navigator.language) || 'en';
  }

  /**
   * Turns whatever your send function threw into a TitliGiftError: a TitliGiftError, the API's error body
   * ({ error: { code, user_message, ... } } or the inner object, as your server relayed it), an Error with a
   * `code`, or anything else (code `unknown`).
   */
  TitliGiftError.from = function (thrown, request) {
    if (thrown instanceof TitliGiftError) {
      if (!thrown.request && request) thrown.request = request;
      return thrown;
    }
    var t = thrown && typeof thrown === 'object' ? thrown : {};
    var body = t.error && typeof t.error === 'object' ? t.error : t.body && t.body.error && typeof t.body.error === 'object' ? t.body.error : t;
    var raw = body.code != null ? body.code : body.error_code;
    if (giftErrorCode(raw) === 'unknown' && body.error_code != null) raw = body.error_code;
    if (giftErrorCode(raw) === 'unknown' && body.legacy_code != null && giftErrorCode(body.legacy_code) !== 'unknown') raw = body.legacy_code;
    var status = num(t.status != null ? t.status : body.status, NaN);
    var price = num(body.price != null ? body.price : t.price, NaN);
    return new TitliGiftError(raw, str(body.message) || (typeof thrown === 'string' ? thrown : '') || 'The gift was not sent.', {
      rawCode: raw == null ? 'unknown' : raw,
      userMessage: str(body.user_message != null ? body.user_message : body.userMessage) || null,
      userMessageHi: str(body.user_message_hi != null ? body.user_message_hi : body.userMessageHi) || null,
      userCode: str(body.user_code != null ? body.user_code : body.userCode) || null,
      status: isFinite(status) ? status : undefined,
      price: isFinite(price) ? price : undefined,
      legacyCode: str(body.legacy_code != null ? body.legacy_code : body.legacyCode) || undefined,
      refunded: body.refunded === true || t.refunded === true,
      request: request,
    });
  };

  /**
   * Gifts of one call or live stream (`session.gifts`). Also usable on its own: `new TitliCall.TitliGifts()`.
   *   catalog      the parsed list ({ enabled, version, currency, gifts }) or null
   *   enabled      true when the list is on and has at least one gift to show
   *   list         the gifts to show (hidden ones left out), with your prices
   *   version      changes when the list or a price changes; reload the list when your server reports a new one
   *   maxCount     the most gifts one send may carry (`max_count` of the list; 99 when the list does not say)
   *   canSend      enabled, `onSendGift` is set, and the call or live has not ended
   *   ended        true once the call or live is over: `send` then rejects with `gift_not_in_session`
   *   onSendGift   your function (request) => Promise: ask YOUR server to send, resolve with its answer, and throw
   *                the error body it relays when the gift was not sent
   *   sending      true while a send is waiting for your function
   *   needsReload  true after a send failed because the gift is gone or its price changed, or `applyBrief` saw
   *                another `version`: fetch the list again and give it to `setCatalog`
   *   pendingRequest  the request whose outcome is not known yet (no answer, or `status: 'pending'`), or null
   *   lastRequest, lastError
   * Events: on('change', fn) after anything above changes; on('sent', fn({ request, result })); on('error', fn(err));
   * on('reloadNeeded', fn({ code, giftId, price })) when the list should be fetched again.
   */
  function TitliGifts() {
    Emitter.call(this);
    this.catalog = null;
    this.onSendGift = null;
    this.needsReload = false;
    this.lastRequest = null;
    this.lastError = null;
    this.pendingRequest = null;
    this.ended = false;
    this._pending = 0;
  }
  TitliGifts.prototype = Object.create(Emitter.prototype);
  TitliGifts.prototype.constructor = TitliGifts;
  Object.defineProperties(TitliGifts.prototype, {
    list: { get: function () { return this.catalog ? this.catalog.gifts.filter(function (g) { return !g.hidden; }) : []; } },
    enabled: { get: function () { return !!this.catalog && this.catalog.enabled && this.list.length > 0; } },
    version: { get: function () { return this.catalog ? this.catalog.version : null; } },
    currency: { get: function () { return this.catalog ? this.catalog.currency : null; } },
    maxCount: { get: function () { return this.catalog ? this.catalog.maxCount : GIFT_MAX_COUNT; } },
    canSend: { get: function () { return !this.ended && this.enabled && typeof this.onSendGift === 'function'; } },
    sending: { get: function () { return this._pending > 0; } },
  });

  /**
   * Sets (or with null, clears) the gift list. Takes what GET /v1/gifts answers, as your server relayed it.
   * The short { enabled, version } object of a call-create or stream-join answer has no list: it is handed to
   * `applyBrief`, so the list you already have stays.
   */
  TitliGifts.prototype.setCatalog = function (json) {
    var c = json == null ? null : parseGiftCatalog(json);
    if (c && !c.hasList) { this.applyBrief(c); return this.catalog; }
    this.catalog = c;
    this.needsReload = false;
    this.emit('change');
    return this.catalog;
  };

  /**
   * True when the short { enabled, version } object (the `gifts` field of a call-create or stream-join answer) says
   * the list you hold is not the current one: another `version`, or gifts are on and there is no list yet.
   */
  TitliGifts.prototype.isStale = function (brief) {
    var b = brief && brief.hasList === false ? brief : parseGiftCatalog(brief);
    if (!b) return false;
    if (!this.catalog) return b.enabled;
    return !!b.version && b.version !== this.catalog.version;
  };

  /**
   * Takes the short { enabled, version } object: switches `enabled` to what it says and sets `needsReload` when the
   * list is stale. The list itself is never dropped. Returns true when you should fetch the list again.
   */
  TitliGifts.prototype.applyBrief = function (brief) {
    var b = brief && brief.hasList === false ? brief : parseGiftCatalog(brief);
    if (!b) return this.needsReload;
    var stale = this.isStale(b);
    if (this.catalog) this.catalog.enabled = b.enabled;
    if (stale) this.needsReload = true;
    this.emit('change');
    if (stale) this.emit('reloadNeeded', { code: 'version_changed', giftId: null, price: null });
    return this.needsReload;
  };

  /**
   * Forgets the request whose outcome was not known (`pendingRequest`), so the next send of that gift is a new gift
   * with a new clientRequestId. Call it when your server told the app how that send ended (`gift.sent` or
   * `gift.failed`).
   */
  TitliGifts.prototype.clearPending = function () {
    if (!this.pendingRequest) return;
    this.pendingRequest = null;
    this.emit('change');
  };

  // The call or live is over: nothing can be sent any more.
  TitliGifts.prototype._end = function () {
    if (this.ended) return;
    this.ended = true;
    this.emit('change');
  };

  // A gift of the local end user arrived as a live event: a send of it that was still open went through.
  TitliGifts.prototype._arrived = function (giftId) {
    if (this.pendingRequest && this.pendingRequest.giftId === giftId && !this.sending) this.clearPending();
  };

  /** Sets your send function (or null). */
  TitliGifts.prototype.setSendHandler = function (fn) {
    this.onSendGift = typeof fn === 'function' ? fn : null;
    this.emit('change');
  };

  /** A gift of the list by id (hidden ones too), or null. */
  TitliGifts.prototype.find = function (giftId) {
    var list = this.catalog ? this.catalog.gifts : [];
    for (var i = 0; i < list.length; i++) if (list[i].giftId === String(giftId)) return list[i];
    return null;
  };

  // A gift event without art (a live stream's feed) gets the art of the list.
  TitliGifts.prototype._fill = function (g) {
    var known = g && g.giftId ? this.find(g.giftId) : null;
    if (!known) return;
    if (!g.iconUrl) g.iconUrl = known.iconUrl;
    if (!g.animationUrl) g.animationUrl = known.animationUrl;
    if (!g.name) g.name = known.name;
  };

  /**
   * Sends a gift through your `onSendGift` function and resolves with what it returned.
   * @param {object|string} gift a gift of `list` (or its id)
   * @param {number} [count] 1 to `maxCount`, default 1
   * @param {object} [opts] { clientRequestId }: only to repeat an earlier request yourself
   * A new `clientRequestId` (UUID) is made for every send. One case reuses the previous id: the same gift and count
   * sent again while the outcome of the previous try is not known (`pendingRequest`): it failed with
   * `retryable: true` (no answer, 429, 5xx), or your function resolved with `status: 'pending'`. The same id makes
   * sure it is never charged twice. An error with `refunded: true`, and any other clear answer, is final: the next
   * send gets a new id. Rejects with a TitliGiftError; `err.request.clientRequestId` is the id that was used.
   * After the call or live ended it rejects with `gift_not_in_session` without calling your function.
   */
  TitliGifts.prototype.send = function (gift, count, opts) {
    var self = this;
    opts = opts || {};
    var g = typeof gift === 'string' || typeof gift === 'number' ? this.find(gift) : gift && gift.giftId ? gift : null;
    var n = count == null ? 1 : Number(count);
    function refuse(code, message) {
      var e = new TitliGiftError(code, message, { local: true });
      self.emit('error', e);
      return Promise.reject(e);
    }
    if (this.ended) return refuse('gift_not_in_session', 'The call or live has ended, so a gift cannot be sent.');
    if (!this.enabled) return refuse('gifts_disabled', 'Gifts are off: set a gift list with enabled: true and at least one gift (gifts.setCatalog) first.');
    if (typeof this.onSendGift !== 'function') return refuse('gifts_disabled', 'No onSendGift function is set, so the gift cannot reach your server.');
    if (!g) return refuse('gift_unavailable', 'This gift is not in the list.');
    if (Math.floor(n) !== n || n < 1 || n > this.maxCount) return refuse('invalid_request', 'count must be a whole number from 1 to ' + this.maxCount + '.');

    var open = this.pendingRequest;
    var id = opts.clientRequestId ? String(opts.clientRequestId)
      : open && open.giftId === g.giftId && open.count === n ? open.clientRequestId
      : newClientRequestId();
    var req = { gift: g, giftId: g.giftId, count: n, clientRequestId: id, expectedPrice: g.price };
    Object.defineProperty(req, 'toJSON', { value: function () { return giftRequestBody(req); } });
    this.lastRequest = req;
    this.lastError = null;
    this._pending++;
    this.emit('change');
    var p;
    try { p = Promise.resolve(this.onSendGift(req)); } catch (e) { p = Promise.reject(e); }
    function settle(unknown) {
      if (unknown) self.pendingRequest = req;
      else if (self.pendingRequest && self.pendingRequest.clientRequestId === req.clientRequestId) self.pendingRequest = null;
    }
    return p.then(function (result) {
      self._pending--;
      settle(!!result && typeof result === 'object' && result.status === 'pending');
      self.emit('sent', { request: req, result: result });
      self.emit('change');
      return result;
    }, function (thrown) {
      var err = TitliGiftError.from(thrown, req);
      self._pending--;
      settle(err.retryable);
      if (self.lastRequest === req) self.lastError = err;
      var reload = err.code === 'gift_unavailable' || err.code === 'gift_price_changed';
      if (reload) {
        self.needsReload = true;
        // The answer carries the new price of one gift: show it, so the next tap on Send confirms that price.
        var known = err.code === 'gift_price_changed' && err.price > 0 ? self.find(req.giftId) : null;
        if (known) known.price = err.price;
      }
      self.emit('error', err);
      self.emit('change');
      if (reload) self.emit('reloadNeeded', { code: err.code, giftId: req.giftId, price: err.price });
      throw err;
    });
  };

  // ---------------------------------------------------------------- viewer UI

  var CSS = [
    '.tvl-root{position:relative;width:100%;height:100%;min-height:320px;background:#0a0b1f;overflow:hidden;color:#fff;font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}',
    '.tvl-root video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}',
    '.tvl-wait{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:rgba(255,255,255,.8)}',
    '.tvl-scrim-t,.tvl-scrim-b{position:absolute;left:0;right:0;pointer-events:none}',
    '.tvl-scrim-t{top:0;height:120px;background:linear-gradient(rgba(0,0,0,.55),transparent)}',
    '.tvl-scrim-b{bottom:0;height:220px;background:linear-gradient(transparent,rgba(0,0,0,.6))}',
    '.tvl-top{position:absolute;top:0;left:0;right:0;display:flex;align-items:center;gap:8px;padding:12px 14px}',
    '.tvl-live{background:#e5484d;border-radius:6px;padding:2px 8px;font-size:11px;font-weight:800;letter-spacing:.06em}',
    '.tvl-name{font-weight:700;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:45%}',
    '.tvl-count{background:rgba(0,0,0,.35);border-radius:99px;padding:2px 9px;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}',
    '.tvl-close{margin-left:auto;width:36px;height:36px;border-radius:50%;border:0;background:rgba(0,0,0,.4);color:#fff;font-size:16px;font-weight:700;cursor:pointer}',
    '.tvl-close:focus-visible,.tvl-unmute:focus-visible{outline:2px solid #fff;outline-offset:2px}',
    '.tvl-mark{position:absolute;top:58px;right:16px;font-weight:800;font-size:16px;color:rgba(255,255,255,.5);text-shadow:0 0 4px rgba(0,0,0,.4);pointer-events:none;user-select:none}',
    '.tvl-away{position:absolute;top:96px;left:50%;transform:translateX(-50%);max-width:calc(100% - 32px);background:rgba(20,16,0,.7);color:#ffd58a;border-radius:99px;padding:8px 14px;font-size:13px;font-weight:600;text-align:center}',
    '.tvl-feed{position:absolute;left:12px;right:72px;bottom:16px;display:flex;flex-direction:column;gap:6px;align-items:flex-start;pointer-events:none}',
    '.tvl-toast{background:rgba(109,74,255,.85);border-radius:99px;padding:6px 12px;font-size:13px;font-weight:700;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.tvl-line{background:rgba(0,0,0,.35);border-radius:12px;padding:5px 10px;font-size:13px;max-width:100%;overflow-wrap:anywhere}',
    '.tvl-line b{color:rgba(255,255,255,.75);margin-right:4px}.tvl-line b.tvl-host{color:#ffb224}',
    '.tvl-unmute{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);border:0;border-radius:99px;padding:10px 18px;background:#6d4aff;color:#fff;font:inherit;font-weight:700;cursor:pointer}',
    '.tvl-end{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(10,11,31,.72);font-size:20px;font-weight:700;text-align:center;padding:0 32px}',
    '.tvl-gl{position:absolute;inset:0;pointer-events:none;color:var(--titli-sheet-ink,#fff);font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;z-index:5}',
    '.tvl-gl>*{pointer-events:auto}',
    '.tvl-gbtn{position:absolute;right:12px;bottom:16px;width:48px;height:48px;border-radius:50%;border:0;background:var(--titli-accent,#6d4aff);color:#fff;font-size:22px;line-height:1;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.35)}',
    '.tvl-gl button:focus-visible{outline:2px solid #fff;outline-offset:2px}',
    '.tvl-gtoasts{position:absolute;left:12px;right:72px;bottom:16px;display:flex;flex-direction:column;gap:6px;align-items:flex-start;pointer-events:none}',
    '.tvl-gback{position:absolute;inset:0;background:rgba(0,0,0,.45)}',
    '.tvl-gsheet{position:absolute;left:0;right:0;bottom:0;max-height:72%;display:flex;flex-direction:column;background:var(--titli-sheet-bg,#14162e);border-radius:16px 16px 0 0;box-shadow:0 -6px 24px rgba(0,0,0,.4)}',
    '.tvl-ghead{display:flex;align-items:center;padding:12px 14px 6px;font-weight:700;font-size:15px}',
    '.tvl-gx{margin-left:auto;width:32px;height:32px;border-radius:50%;border:0;background:rgba(255,255,255,.12);color:inherit;font-size:14px;cursor:pointer}',
    '.tvl-ggrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(76px,1fr));gap:8px;padding:8px 12px;overflow-y:auto;min-height:0}',
    '.tvl-gift{display:flex;flex-direction:column;align-items:center;gap:2px;padding:8px 4px;border:2px solid transparent;border-radius:12px;background:rgba(255,255,255,.06);color:inherit;font:inherit;cursor:pointer;min-width:0}',
    '.tvl-gift[aria-pressed="true"]{border-color:var(--titli-accent,#6d4aff);background:rgba(109,74,255,.18)}',
    '.tvl-gift img,.tvl-gift .tvl-gph{width:44px;height:44px;object-fit:contain;font-size:30px;line-height:44px;text-align:center}',
    '.tvl-gname{max-width:100%;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.tvl-gprice{font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;opacity:.85}',
    '.tvl-gerr{padding:0 14px;color:#ffb4b4;font-size:13px}',
    '.tvl-gfoot{display:flex;align-items:center;gap:8px;padding:10px 12px 14px}',
    '.tvl-gstep{width:36px;height:36px;border-radius:50%;border:0;background:rgba(255,255,255,.12);color:inherit;font-size:18px;cursor:pointer}',
    '.tvl-gcount{min-width:28px;text-align:center;font-weight:700;font-variant-numeric:tabular-nums}',
    '.tvl-gsend{margin-left:auto;border:0;border-radius:99px;padding:10px 18px;background:var(--titli-accent,#6d4aff);color:#fff;font:inherit;font-weight:700;cursor:pointer}',
    '.tvl-gl button:disabled{opacity:.5;cursor:not-allowed}',
    '.tvl-root [hidden],.tvl-gl [hidden]{display:none!important}',
  ].join('\n');

  function injectCss() {
    if (typeof document === 'undefined' || document.getElementById('titli-viewer-css')) return;
    var st = document.createElement('style');
    st.id = 'titli-viewer-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function el(tag, cls, parent) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (parent) parent.appendChild(e);
    return e;
  }

  function ViewerUI(container, strings, onLeave) {
    injectCss();
    this.s = strings;
    var root = this.root = el('div', 'tvl-root', container);
    this.videoSlot = el('div', '', root);
    this.wait = el('div', 'tvl-wait', root);
    this.wait.textContent = strings.waitingForHost;
    el('div', 'tvl-scrim-t', root);
    el('div', 'tvl-scrim-b', root);
    var top = el('div', 'tvl-top', root);
    el('span', 'tvl-live', top).textContent = strings.live;
    this.name = el('span', 'tvl-name', top);
    this.count = el('span', 'tvl-count', top);
    this.count.hidden = true;
    var close = el('button', 'tvl-close', top);
    close.type = 'button';
    close.textContent = '✕';
    close.setAttribute('aria-label', strings.leave);
    close.addEventListener('click', onLeave);
    var mark = el('div', 'tvl-mark', root);
    mark.textContent = strings.watermark;
    mark.setAttribute('aria-hidden', 'true');
    this.away = el('div', 'tvl-away', root);
    this.away.textContent = strings.hostAway;
    this.away.hidden = true;
    var feed = el('div', 'tvl-feed', root);
    feed.setAttribute('aria-live', 'polite');
    this.gifts = el('div', '', feed);
    this.gifts.style.cssText = 'display:flex;flex-direction:column;gap:6px;align-items:flex-start';
    this.chat = el('div', '', feed);
    this.chat.style.cssText = 'display:flex;flex-direction:column;gap:6px;align-items:flex-start';
    this.unmute = el('button', 'tvl-unmute', root);
    this.unmute.type = 'button';
    this.unmute.textContent = strings.tapForSound;
    this.unmute.hidden = true;
    this.end = el('div', 'tvl-end', root);
    this.end.setAttribute('role', 'status');
    this.end.hidden = true;
    this.timers = [];
  }
  ViewerUI.prototype.setVideo = function (mediaEl) {
    this.videoSlot.textContent = '';
    if (mediaEl) {
      mediaEl.setAttribute('playsinline', '');
      this.videoSlot.appendChild(mediaEl);
    }
    this.wait.hidden = !!mediaEl;
  };
  ViewerUI.prototype.setName = function (n) { this.name.textContent = n || ''; };
  ViewerUI.prototype.setViewers = function (n) { this.count.hidden = false; this.count.textContent = this.s.viewers(n); };
  ViewerUI.prototype.setAway = function (on) { this.away.hidden = !on; };
  ViewerUI.prototype.renderChat = function (chat) {
    var box = this.chat;
    box.textContent = '';
    chat.slice(-CHAT_LINES).forEach(function (m) {
      var line = el('div', 'tvl-line', box);
      var b = el('b', m.from.role === 'host' ? 'tvl-host' : '', line);
      b.textContent = m.from.name || '…';
      line.appendChild(document.createTextNode(m.text));
    });
  };
  ViewerUI.prototype.giftToast = function (e, own) {
    var box = this.gifts;
    while (box.childNodes.length >= 3) box.removeChild(box.firstChild);
    var t = el('div', 'tvl-toast', box);
    t.textContent = '🎁 ' + giftLine(this.s, e, own);
    this.timers.push(setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, GIFT_TOAST_MS));
  };
  // message: the server's sentence for the viewer (a session we ended ourselves carries one with a short code).
  ViewerUI.prototype.showEnd = function (type, message) {
    this.end.textContent = message || (type === 'kicked' ? this.s.kicked : this.s.ended);
    this.end.hidden = false;
  };
  ViewerUI.prototype.destroy = function (keepEnd) {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.videoSlot.textContent = '';
    if (!keepEnd && this.root.parentNode) this.root.parentNode.removeChild(this.root);
  };

  // ---------------------------------------------------------------- gift button + sheet

  // "You sent…" only for a gift of the local end user (`own`); anyone else without a name is "Someone".
  function giftLine(strings, e, own) {
    if (own && typeof strings.giftSentByYou === 'function') return strings.giftSentByYou(e.gift.count, e.gift.name);
    return strings.giftSent(e.from.name, e.gift.count, e.gift.name);
  }

  // The end user of a join token: the identity is `eu_<end_user_id>` in a call and `lv_<12 hex>_<end_user_id>` for a
  // viewer of a live stream. Null for anything else.
  function endUserOfIdentity(identity) {
    var m = /^(?:eu_|lv_[0-9a-f]{12}_)(.+)$/.exec(String(identity || ''));
    return m ? m[1] : null;
  }

  // A layer over the container: a round gift button, and a sheet with the gifts (icon, name, your price), a count
  // stepper and Send. Colours: CSS variables --titli-accent, --titli-sheet-bg, --titli-sheet-ink on the container.
  function GiftUI(parent, gifts, strings, ownToasts) {
    injectCss();
    var self = this;
    this.gifts = gifts;
    this.s = strings;
    this.selected = null;
    this.count = 1;
    this.error = null;
    this.timers = [];
    if (typeof getComputedStyle === 'function' && getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
    var layer = this.layer = el('div', 'tvl-gl', parent);
    this.toasts = ownToasts ? el('div', 'tvl-gtoasts', layer) : null;
    if (this.toasts) this.toasts.setAttribute('aria-live', 'polite');
    var btn = this.btn = el('button', 'tvl-gbtn', layer);
    btn.type = 'button';
    btn.textContent = '🎁';
    btn.setAttribute('aria-label', strings.gifts);
    btn.addEventListener('click', function () { self.open(); });

    this.back = el('div', 'tvl-gback', layer);
    this.back.hidden = true;
    this.back.addEventListener('click', function () { self.close(); });
    var sheet = this.sheet = el('div', 'tvl-gsheet', layer);
    sheet.hidden = true;
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', strings.gifts);
    sheet.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') self.close(); });
    var head = el('div', 'tvl-ghead', sheet);
    el('span', '', head).textContent = strings.gifts;
    var x = el('button', 'tvl-gx', head);
    x.type = 'button';
    x.textContent = '✕';
    x.setAttribute('aria-label', strings.close);
    x.addEventListener('click', function () { self.close(); });
    this.grid = el('div', 'tvl-ggrid', sheet);
    this.err = el('div', 'tvl-gerr', sheet);
    this.err.setAttribute('role', 'alert');
    this.err.hidden = true;
    var foot = el('div', 'tvl-gfoot', sheet);
    this.minus = el('button', 'tvl-gstep', foot);
    this.minus.type = 'button';
    this.minus.textContent = '−';
    this.minus.setAttribute('aria-label', strings.giftFewer);
    this.minus.addEventListener('click', function () { self.setCount(self.count - 1); });
    this.num = el('span', 'tvl-gcount', foot);
    this.num.setAttribute('aria-label', strings.giftCount);
    this.plus = el('button', 'tvl-gstep', foot);
    this.plus.type = 'button';
    this.plus.textContent = '+';
    this.plus.setAttribute('aria-label', strings.giftMore);
    this.plus.addEventListener('click', function () { self.setCount(self.count + 1); });
    this.sendBtn = el('button', 'tvl-gsend', foot);
    this.sendBtn.type = 'button';
    this.sendBtn.addEventListener('click', function () { self.send(); });
    this.render();
  }
  GiftUI.prototype.open = function () {
    if (!this.gifts.canSend) return;
    this.error = null;
    this.back.hidden = this.sheet.hidden = false;
    this.render();
    this.sendBtn.focus();
  };
  GiftUI.prototype.close = function () {
    if (this.sheet.hidden) return;
    this.back.hidden = this.sheet.hidden = true;
    this.btn.focus();
  };
  GiftUI.prototype.setCount = function (n) {
    this.count = Math.max(1, Math.min(this.gifts.maxCount, n));
    this.error = null;
    this.renderFoot();
  };
  GiftUI.prototype.send = function () {
    var self = this, g = this.selected;
    if (!g || this.gifts.sending) return;
    this.error = null;
    this.gifts.send(g, this.count).then(function () {
      self.count = 1;
      self.close();
    }, function (e) {
      self.error = e.userMessageFor() || self.s.giftFailed;
      self.render();
    });
    this.renderFoot();
  };
  // Shows or hides everything for the current state of `gifts`, and redraws the grid.
  GiftUI.prototype.render = function () {
    var self = this, gifts = this.gifts, list = gifts.list;
    this.btn.hidden = !gifts.canSend;
    if (!gifts.canSend) { this.back.hidden = this.sheet.hidden = true; return; }
    if (this.sheet.hidden) return;
    if (!this.selected || !list.some(function (g) { return g.giftId === self.selected.giftId; })) this.selected = list[0];
    else this.selected = gifts.find(this.selected.giftId);
    this.grid.textContent = '';
    list.forEach(function (g) {
      var b = el('button', 'tvl-gift', self.grid);
      b.type = 'button';
      b.setAttribute('aria-pressed', g.giftId === self.selected.giftId ? 'true' : 'false');
      var ph = function () { var s = el('span', 'tvl-gph'); s.textContent = '🎁'; s.setAttribute('aria-hidden', 'true'); return s; };
      if (g.iconUrl) {
        var img = el('img', '', b);
        img.alt = '';
        img.loading = 'lazy';
        img.addEventListener('error', function () { if (img.parentNode) img.parentNode.replaceChild(ph(), img); });
        img.src = g.iconUrl;
      } else b.appendChild(ph());
      el('span', 'tvl-gname', b).textContent = g.name;
      el('span', 'tvl-gprice', b).textContent = formatGiftPrice(g.price, g.currency);
      b.addEventListener('click', function () { self.selected = g; self.error = null; self.render(); });
    });
    this.renderFoot();
  };
  GiftUI.prototype.renderFoot = function () {
    var g = this.selected, busy = this.gifts.sending;
    this.num.textContent = String(this.count);
    this.minus.disabled = busy || this.count <= 1;
    if (this.count > this.gifts.maxCount) this.count = this.gifts.maxCount;
    this.num.textContent = String(this.count);
    this.plus.disabled = busy || this.count >= this.gifts.maxCount;
    this.sendBtn.disabled = busy || !g;
    this.sendBtn.textContent = busy ? this.s.sendingGift : this.s.sendGift + (g ? ' · ' + formatGiftPrice(g.price * this.count, g.currency) : '');
    this.err.hidden = !this.error;
    this.err.textContent = this.error || '';
  };
  GiftUI.prototype.toast = function (e, own) {
    var box = this.toasts;
    if (!box) return;
    while (box.childNodes.length >= 3) box.removeChild(box.firstChild);
    var t = el('div', 'tvl-toast', box);
    t.textContent = '🎁 ' + giftLine(this.s, e, own);
    this.timers.push(setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, GIFT_TOAST_MS));
  };
  GiftUI.prototype.destroy = function () {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    if (this.layer.parentNode) this.layer.parentNode.removeChild(this.layer);
  };

  // ---------------------------------------------------------------- session

  function resolveContainer(c) {
    if (!c) return null;
    if (typeof c === 'string') return document.querySelector(c);
    return c;
  }

  /**
   * Joins a call or a live stream.
   * @param {string} url `livekit_url` from your backend
   * @param {string} token participant token (call) or viewer token (live stream) from your backend
   * @param {object} [options]
   *   mode: 'viewer' | 'call' (default: viewer when the token cannot publish)
   *   container: Element or selector; viewer mode renders its UI there, call mode shows the remote video there
   *   onLiveEvent(evt): every live event (viewer mode), and the `gift` event in a call
   *   giftCatalog: the gift list your server relays from GET /v1/gifts (JSON or object); see session.gifts
   *   onGiftsReloadNeeded({ code, giftId, price }): the gift list should be fetched again (a send answered
   *     gift_unavailable or gift_price_changed, with the new `price` of one gift; or `applyBrief` saw another
   *     version, code 'version_changed'). Fetch it from YOUR server and call session.gifts.setCatalog(list).
   *   endUserId: your ID of the user who joins; only needed when the token is not a Titli join token (it is read
   *     from the token otherwise). Used to tell this user's own gifts from other viewers'.
   *   onSendGift(request): your function that asks YOUR server to send the gift; returns a promise.
   *     request = { gift, giftId, count, clientRequestId, expectedPrice }; JSON.stringify(request) gives
   *     { gift_id, count, client_request_id, expected_price }. With a catalog and this function set, a gift
   *     button and sheet appear in the container.
   *   onConnected({ room, session }): once the media room is connected (before the microphone and camera are on)
   *   onDisconnected({reason, serverReason, endCode, userCode, userMessage}): once, when the session ends
   *     reason: 'left' | 'ended' | 'kicked' | 'server' | 'removed' | 'lost'. When the server ended it, userMessage is a
   *     neutral sentence you can show your user as is (e.g. "This call has ended. Please try again later. (code VB-410)")
   *   strings: partial override of the viewer texts
   *   keepEndMessage: keep the end message in the container after leaving (default true)
   *   livekit: the livekit-client module (default: global LivekitClient)
   * @returns {Promise<TitliSession>}
   */
  function join(url, token, options) {
    options = options || {};
    var LK = options.livekit || (typeof LivekitClient !== 'undefined' ? LivekitClient : null);
    if (!LK) return Promise.reject(new Error('Load livekit-client before titli-call.js'));
    var info;
    try { info = parseToken(token); } catch (e) { return Promise.reject(new Error('The token is not a valid Titli token.')); }
    if (info.expiresAt && info.expiresAt * 1000 < Date.now()) return Promise.reject(new Error('The token has expired. Ask your server for a new one.'));
    var viewer = options.mode === 'viewer' || (options.mode !== 'call' && !info.canPublish);
    var session = new TitliSession(LK, info, viewer, options);
    return session._connect(String(url).trim(), String(token).trim()).then(function () { return session; });
  }

  function TitliSession(LK, info, viewer, options) {
    Emitter.call(this);
    this.LK = LK;
    this.tokenInfo = info;
    this.isViewer = viewer;
    this.options = options;
    this.strings = Object.assign({}, DEFAULT_STRINGS, options.strings || {});
    this.room = new LK.Room({ adaptiveStream: true, dynacast: true });
    this.state = { connected: false, ended: false, viewers: null, hostAway: false, chat: [], liveEnd: null, host: null };
    this.container = typeof document !== 'undefined' ? resolveContainer(options.container) : null;
    this.ui = null;
    this._audio = [];
    this._endTimer = null;
    this._forced = null;
    this.giftUi = null;
    var self = this;
    /** Gifts for this call or live stream: the list, `send(gift, count)`, `setCatalog(json)`. */
    this.gifts = new TitliGifts();
    if (typeof options.onSendGift === 'function') this.gifts.onSendGift = options.onSendGift;
    if (options.giftCatalog) this.gifts.setCatalog(options.giftCatalog);
    this.gifts.on('change', function () { self._syncGiftUi(); });
    if (typeof options.onGiftsReloadNeeded === 'function') this.gifts.on('reloadNeeded', options.onGiftsReloadNeeded);
    /** Your ID of the local end user (from the token, or `options.endUserId`), or null. */
    this.endUserId = options.endUserId != null ? String(options.endUserId) : endUserOfIdentity(info.identity);
    if (typeof options.onLiveEvent === 'function') this.on('liveEvent', options.onLiveEvent);
    if (typeof options.onDisconnected === 'function') this.on('disconnected', options.onDisconnected);
    if (typeof options.onConnected === 'function') this.on('connected', options.onConnected);
  }
  TitliSession.prototype = Object.create(Emitter.prototype);
  TitliSession.prototype.constructor = TitliSession;

  TitliSession.prototype._connect = function (url, token) {
    var self = this, LK = this.LK, RE = LK.RoomEvent, room = this.room;
    if (this.isViewer && this.container) {
      this.ui = new ViewerUI(this.container, this.strings, function () { self.leave(); });
      this.ui.unmute.addEventListener('click', function () {
        room.startAudio().catch(function () {});
      });
    }
    room
      .on(RE.TrackSubscribed, function (track, _pub, p) { self._onTrack(track, p); })
      .on(RE.TrackUnsubscribed, function (track) { self._offTrack(track); })
      .on(RE.ParticipantConnected, function () { self._refreshHost(); })
      .on(RE.ParticipantDisconnected, function () { self._refreshHost(); })
      .on(RE.Disconnected, function (reason) { self._finish(self._mapReason(reason)); });
    room.on(RE.DataReceived, function (payload, _p, _k, topic) {
      if (topic !== LIVE_TOPIC || self.state.ended) return;
      var e = parseLiveEvent(payload);
      if (!e) return;
      if (e.type === 'gift') self.gifts._fill(e.gift);
      if (self.isViewer) self._handleLive(e);
      else if (e.type === 'gift') self._handleCallGift(e); // a call gets the gifts its own user sent, nothing else
    });
    if (this.isViewer) {
      if (RE.AudioPlaybackStatusChanged) {
        room.on(RE.AudioPlaybackStatusChanged, function () {
          if (self.ui) self.ui.unmute.hidden = room.canPlaybackAudio;
        });
      }
    }
    return room.connect(url, token, { autoSubscribe: true }).then(function () {
      self.state.connected = true;
      self.emit('connected', { room: room.name, session: self });
      self._syncGiftUi();
      if (self.isViewer) {
        self._refreshHost();
        return room.startAudio().catch(function () {}).then(function () {
          if (self.ui) self.ui.unmute.hidden = room.canPlaybackAudio !== false;
        });
      }
      // Call mode: same as the browser join example.
      return room.localParticipant.setMicrophoneEnabled(true).then(function () {
        return room.localParticipant.setCameraEnabled(true).catch(function () { /* audio call: no camera grant */ });
      });
    }, function (err) {
      if (self.ui) self.ui.destroy(false);
      throw new Error('Could not join: ' + (err && err.message ? err.message : err));
    });
  };

  TitliSession.prototype._hostParticipant = function () {
    var list = Array.from(this.room.remoteParticipants.values());
    return list.find(function (p) { return p.identity === LIVE_HOST_IDENTITY; }) || list[0] || null;
  };

  TitliSession.prototype._refreshHost = function () {
    var p = this._hostParticipant();
    this.state.host = p ? { identity: p.identity, name: p.name || p.identity } : null;
    if (this.ui) this.ui.setName(this.options.title || (p ? p.name || '' : ''));
  };

  TitliSession.prototype._onTrack = function (track, p) {
    var LK = this.LK;
    if (this.isViewer) {
      var host = this._hostParticipant();
      if (host && p.identity !== host.identity) return; // only the relayed host
      if (track.kind === LK.Track.Kind.Audio) {
        var a = track.attach();
        a.style.display = 'none';
        (this.ui ? this.ui.root : document.body).appendChild(a);
        this._audio.push(a);
      } else if (track.kind === LK.Track.Kind.Video) {
        this._video = track;
        if (this.ui) this.ui.setVideo(track.attach());
      }
      this._refreshHost();
      return;
    }
    if (track.kind === LK.Track.Kind.Video) {
      if (this.container) {
        this.container.querySelectorAll('video').forEach(function (m) { m.remove(); });
        this.container.prepend(track.attach());
      }
    } else {
      var au = track.attach();
      document.body.appendChild(au);
      this._audio.push(au);
    }
  };

  TitliSession.prototype._offTrack = function (track) {
    track.detach().forEach(function (m) { if (m.parentNode) m.parentNode.removeChild(m); });
    if (this.isViewer && track === this._video) {
      this._video = null;
      if (this.ui) this.ui.setVideo(null);
    }
  };

  TitliSession.prototype._handleLive = function (e) {
    var s = this.state, ui = this.ui, self = this;
    switch (e.type) {
      case 'chat':
        s.chat.push({ id: e.id, at: e.at, from: e.from, text: e.text });
        if (s.chat.length > CHAT_KEEP) s.chat.splice(0, s.chat.length - CHAT_KEEP);
        if (ui) ui.renderChat(s.chat);
        break;
      case 'gift': {
        var own = this._isOwn(e);
        if (own) this.gifts._arrived(e.gift.giftId);
        if (ui) ui.giftToast(e, own);
        break;
      }
      case 'viewers':
        s.viewers = e.viewers;
        if (ui) ui.setViewers(e.viewers);
        break;
      case 'host_away':
      case 'host_back':
        s.hostAway = e.type === 'host_away';
        if (ui) ui.setAway(s.hostAway);
        break;
      case 'ended':
      case 'kicked':
        if (s.liveEnd) return;
        s.liveEnd = { type: e.type, reason: e.reason, endCode: e.endCode, userCode: e.userCode, userMessage: e.userMessage };
        // A stream the host ended and a removal keep their own wording; a session we cut shows the server's sentence.
        if (ui) { ui.setAway(false); ui.showEnd(e.type, SERVER_CUT[e.reason] ? e.userMessage : null); }
        this._endTimer = setTimeout(function () { self._leaveWith(e.type); }, LIVE_END_LEAVE_MS);
        break;
    }
    this.emit('liveEvent', e);
    this.emit('live:' + e.type, e);
  };

  // Sessions we end ourselves (not the host, not a removal): their sentence comes from the server.
  var SERVER_CUT = { balance_zero: true, kill_switch: true };
  function readEndMeta(metadata) {
    try { var m = JSON.parse(metadata || '{}'); return m && typeof m === 'object' ? m : {}; } catch (e) { return {}; }
  }

  // True for a gift of the local end user. A stream's feed carries `from.end_user_id` for every user of your
  // account, so it must match this session's end user.
  TitliSession.prototype._isOwn = function (e) {
    return !!(e && e.from && e.from.endUserId && this.endUserId && e.from.endUserId === this.endUserId);
  };

  // A call's gift message goes only to the end user who sent it (also when a pending send is confirmed later).
  TitliSession.prototype._handleCallGift = function (e) {
    this.gifts._arrived(e.gift.giftId);
    if (this.giftUi) this.giftUi.toast(e, true);
    this.emit('liveEvent', e);
    this.emit('live:gift', e);
  };

  // The gift button and sheet exist only while gifts can be sent: a catalog that is on, with a gift, and a handler.
  TitliSession.prototype._syncGiftUi = function () {
    if (this.state.ended || !this.state.connected || typeof document === 'undefined') return;
    var parent = this.ui ? this.ui.root : this.isViewer ? null : this.container;
    if (!parent) return;
    if (this.gifts.canSend && !this.giftUi) this.giftUi = new GiftUI(parent, this.gifts, this.strings, !this.ui);
    if (this.giftUi) this.giftUi.render();
  };

  TitliSession.prototype._mapReason = function (r) {
    if (this._forced) return this._forced;
    var D = this.LK.DisconnectReason || {};
    if (r === D.CLIENT_INITIATED) return 'left';
    if (r === D.ROOM_DELETED || r === D.SERVER_SHUTDOWN) return this.isViewer ? 'ended' : 'server';
    if (r === D.PARTICIPANT_REMOVED) return this.isViewer ? 'kicked' : 'removed';
    return 'lost';
  };

  TitliSession.prototype._leaveWith = function (reason) {
    if (this.state.ended) return Promise.resolve();
    this._forced = reason;
    var self = this;
    return this.room.disconnect().then(function () { self._finish(reason); }, function () { self._finish(reason); });
  };

  /** Leaves the call or live. Safe to call more than once. */
  TitliSession.prototype.leave = function () {
    return this._leaveWith(this.state.liveEnd ? this.state.liveEnd.type : 'left');
  };

  TitliSession.prototype._finish = function (reason) {
    if (this.state.ended) return;
    this.state.ended = true;
    clearTimeout(this._endTimer);
    this._audio.forEach(function (a) { if (a.parentNode) a.parentNode.removeChild(a); });
    this._audio = [];
    this.gifts._end();
    if (this.giftUi) { this.giftUi.destroy(); this.giftUi = null; }
    if (this.ui) {
      if (reason === 'ended' || reason === 'kicked') this.ui.showEnd(reason, this.state.liveEnd && SERVER_CUT[this.state.liveEnd.reason] ? this.state.liveEnd.userMessage : null);
      this.ui.destroy(this.options.keepEndMessage !== false && (reason === 'ended' || reason === 'kicked'));
    }
    // serverReason / endCode / userCode / userMessage: why the server ended it (room metadata for a call, the `ended`
    // message for a live stream). userMessage is a neutral sentence you can show your user as is.
    var end = this.state.liveEnd ? { end_reason: this.state.liveEnd.reason, end_code: this.state.liveEnd.endCode, user_code: this.state.liveEnd.userCode, user_message: this.state.liveEnd.userMessage } : readEndMeta(this.room && this.room.metadata);
    this.emit('disconnected', { reason: reason, serverReason: end.end_reason || null, endCode: end.end_code || null, userCode: end.user_code || null, userMessage: end.user_message || null });
  };

  // ---------------------------------------------------------------- Quick mode (App Key, no backend)
  //
  // Every request goes to /v1/client/* with the publishable App Key in `X-Titli-App-Key` and the app's own user id in
  // `X-Titli-User`. On the web the browser's Origin identifies the app, so no `X-Titli-App` header is sent, and an
  // App Key never travels in an `Authorization` header.

  var DEFAULT_API_BASE = 'https://api-videosdk.titliapp.com';
  var USER_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
  var DEVICE_KEY = 'titli_device_id';
  var RETRY_5XX_MS = [1000, 2000, 4000];
  var RETRY_429_MAX = 2;
  var RETRY_AFTER_CAP_MS = 30000;

  var LOCAL_MESSAGES = {
    NOT_INITIALIZED: 'Something went wrong. Please try again.',
    INVALID_ARGUMENT: 'Something went wrong. Please try again.',
    NETWORK_ERROR: 'Please check your internet connection and try again.',
    UNKNOWN: 'Something went wrong. Please try again.',
  };

  /**
   * The one error type of Quick mode. Show `userMessage` (or `userMessageFor(language)`) to your user as is.
   *   errorCode      stable public code, e.g. APP_KEY_INVALID, QUICK_MODE_OFF, APP_NOT_ALLOWED, QUICK_DAILY_CAP_REACHED,
   *                  END_USER_DAILY_LIMIT, FORBIDDEN, RATE_LIMITED; local ones: NOT_INITIALIZED, INVALID_ARGUMENT,
   *                  NETWORK_ERROR, UNKNOWN
   *   userCode       short code a user can read out to support (e.g. AK-401), or null
   *   userMessage    a neutral sentence for your user; userMessageHi the same in Hindi (or null)
   *   message        developer text
   *   httpStatus     HTTP status, or null when no answer came
   *   code           the API's lower-case `error.code`, or null
   *   docsUrl        `error.docs_url`, or null
   *   retryAfter     seconds from `Retry-After` on a 429, or null
   *   error          the API's whole `error` object (null for local errors)
   */
  function TitliVideoError(errorCode, message, extra) {
    extra = extra || {};
    this.name = 'TitliVideoError';
    this.errorCode = String(errorCode || 'UNKNOWN');
    this.message = message || this.errorCode;
    this.userCode = extra.userCode || null;
    this.userMessage = extra.userMessage || LOCAL_MESSAGES[this.errorCode] || LOCAL_MESSAGES.UNKNOWN;
    this.userMessageHi = extra.userMessageHi || null;
    this.httpStatus = typeof extra.httpStatus === 'number' ? extra.httpStatus : null;
    this.status = this.httpStatus; // read by TitliGiftError.from
    this.code = extra.code || null;
    this.docsUrl = extra.docsUrl || null;
    this.retryAfter = typeof extra.retryAfter === 'number' ? extra.retryAfter : null;
    this.error = extra.error || null;
    this.stack = new Error(this.message).stack;
  }
  TitliVideoError.prototype = Object.create(Error.prototype);
  TitliVideoError.prototype.constructor = TitliVideoError;
  /** `userMessageHi` for a language tag that starts with "hi" (default: the page's language), else `userMessage`. */
  TitliVideoError.prototype.userMessageFor = function (language) {
    var lang = String(language == null ? pageLanguage() : language).toLowerCase();
    return (/^hi(-|_|$)/.test(lang) && this.userMessageHi) || this.userMessage;
  };
  /** Builds the error from an HTTP status and the API's answer (`{ error: { ... } }`, or anything else). */
  TitliVideoError.fromResponse = function (status, body, retryAfter) {
    var e = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : {};
    var code = str(e.code) || null;
    var errorCode = str(e.error_code) || (code ? code.toUpperCase() : 'HTTP_' + status);
    return new TitliVideoError(errorCode, str(e.message) || 'The request failed (HTTP ' + status + ').', {
      code: code, userCode: str(e.user_code) || null, userMessage: str(e.user_message) || null,
      userMessageHi: str(e.user_message_hi) || null, docsUrl: str(e.docs_url) || null, httpStatus: status,
      retryAfter: retryAfter, error: body && body.error && typeof body.error === 'object' ? body.error : null,
    });
  };

  function localStore(custom) {
    if (custom) return custom;
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (e) { return null; }
  }

  var memoryDeviceId = null;
  // A random id per install, kept in localStorage when the browser allows it (else for the life of the page).
  function loadDeviceId(storage) {
    var ls = localStore(storage), id = null;
    try { id = ls ? ls.getItem(DEVICE_KEY) : null; } catch (e) { id = null; }
    if (id && /^[A-Za-z0-9-]{8,64}$/.test(id)) return id;
    id = memoryDeviceId || newClientRequestId();
    memoryDeviceId = id;
    try { if (ls) ls.setItem(DEVICE_KEY, id); } catch (e) { /* private window or blocked storage */ }
    return id;
  }

  function checkUserId(userId) {
    var u = userId == null ? '' : String(userId);
    if (!USER_ID_RE.test(u)) {
      throw new TitliVideoError('INVALID_ARGUMENT', 'userId must be 1 to 128 characters of A-Z a-z 0-9 _ . : @ - (got "' + u.slice(0, 40) + '").');
    }
    return u;
  }

  function qs(query) {
    if (!query || typeof query !== 'object') return '';
    var parts = [];
    Object.keys(query).forEach(function (k) {
      var v = query[k];
      if (v === undefined || v === null || v === '') return;
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }
  function seg(v) { return encodeURIComponent(String(v == null ? '' : v)); }
  // Copies the defined keys of `src` into a new object under their snake_case names, leaving out `skip`.
  function snake(src, skip) {
    var out = {};
    if (!src || typeof src !== 'object') return out;
    Object.keys(src).forEach(function (k) {
      if (src[k] === undefined || (skip && skip.indexOf(k) >= 0)) return;
      out[k.replace(/[A-Z]/g, function (c) { return '_' + c.toLowerCase(); })] = src[k];
    });
    return out;
  }
  // Session options (container, callbacks, strings, ...) that are not request fields.
  var SESSION_KEYS = ['container', 'mode', 'onLiveEvent', 'onDisconnected', 'onConnected', 'onSendGift', 'giftCatalog',
    'onGiftsReloadNeeded', 'endUserId', 'strings', 'keepEndMessage', 'livekit', 'title', 'gifts', 'onCreated'];

  function defaultSleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /** The HTTP client of Quick mode. `TitliVideo.init` makes one; also usable on its own. */
  function QuickClient(opts) {
    opts = opts || {};
    if (!opts.appKey || typeof opts.appKey !== 'string') throw new TitliVideoError('INVALID_ARGUMENT', 'appKey is required (Console > Projects > Quick mode, it starts with tak_).');
    this.appKey = opts.appKey.trim();
    this.userId = checkUserId(opts.userId);
    this.userName = opts.userName != null ? String(opts.userName) : null;
    this.apiBase = String(opts.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
    this.deviceId = opts.deviceId ? String(opts.deviceId) : loadDeviceId(opts.storage);
    this._fetch = opts.fetch || (typeof fetch === 'function' ? fetch.bind(typeof self !== 'undefined' ? self : globalThis) : null);
    this._sleep = opts.sleep || defaultSleep;
  }

  /** The headers of every request. */
  QuickClient.prototype.headers = function (hasBody) {
    var h = {
      'Accept': 'application/json',
      'X-Titli-App-Key': this.appKey,
      'X-Titli-User': this.userId,
      'X-Titli-Platform': 'web',
      'X-Titli-Device': this.deviceId,
      'X-Titli-SDK': 'web/' + VERSION,
    };
    if (hasBody) h['Content-Type'] = 'application/json';
    return h;
  };

  /**
   * One request with the retry rules: 4xx is final except 429 (waits `Retry-After`, twice at most); 5xx is tried
   * again after 1 s, 2 s and 4 s; a network failure is tried again the same way for GET only. Resolves with the JSON
   * answer, rejects with a TitliVideoError.
   */
  QuickClient.prototype.request = function (method, path, body, query) {
    var self = this;
    if (!this._fetch) return Promise.reject(new TitliVideoError('UNKNOWN', 'No fetch() in this environment; pass { fetch } to TitliVideo.init.'));
    var url = this.apiBase + path + qs(query);
    var hasBody = body !== undefined && body !== null;
    var init = { method: method, headers: this.headers(hasBody) };
    if (hasBody) init.body = JSON.stringify(body);
    var fails = 0, limited = 0;
    function attempt() {
      return Promise.resolve().then(function () { return self._fetch(url, init); }).then(function (res) {
        return res.text().then(function (text) {
          var json = null;
          if (text) { try { json = JSON.parse(text); } catch (e) { json = null; } }
          if (res.status >= 200 && res.status < 300) return json == null ? {} : json;
          var ra = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('Retry-After')) : NaN;
          var retryAfter = isFinite(ra) && ra >= 0 ? ra : null;
          if (res.status === 429 && limited < RETRY_429_MAX) {
            limited++;
            return self._sleep(Math.min(RETRY_AFTER_CAP_MS, (retryAfter == null ? 1 : retryAfter) * 1000)).then(attempt);
          }
          if (res.status >= 500 && fails < RETRY_5XX_MS.length) return self._sleep(RETRY_5XX_MS[fails++]).then(attempt);
          throw TitliVideoError.fromResponse(res.status, json, retryAfter);
        });
      }, function (err) {
        if (method === 'GET' && fails < RETRY_5XX_MS.length) return self._sleep(RETRY_5XX_MS[fails++]).then(attempt);
        throw new TitliVideoError('NETWORK_ERROR', 'No answer from ' + self.apiBase + ': ' + (err && err.message ? err.message : err));
      });
    }
    return attempt();
  };

  var client = null;
  function need() {
    if (!client) throw new TitliVideoError('NOT_INITIALIZED', 'Call TitliVideo.init({ appKey, userId }) first.');
    return client;
  }
  function call(method, path, body, query) {
    try { return need().request(method, path, body, query); } catch (e) { return Promise.reject(e); }
  }
  function withUser(body, key) {
    var b = body || {};
    if (b[key] == null) b[key] = need().userId;
    return b;
  }
  function joinUrl(answer, what) {
    if (!answer || !answer.token || !answer.livekit_url) throw new TitliVideoError('UNKNOWN', 'The ' + what + ' answer has no token or livekit_url.');
  }
  function sessionOptions(opts, extra) {
    var o = {};
    Object.keys(opts || {}).forEach(function (k) { if (SESSION_KEYS.indexOf(k) >= 0) o[k] = opts[k]; });
    return Object.assign(o, extra);
  }
  function sendGiftBody(giftId, count, opts) {
    opts = opts || {};
    var b = { gift_id: String(giftId), count: count == null ? 1 : count, client_request_id: opts.clientRequestId || newClientRequestId() };
    if (opts.expectedPrice != null) b.expected_price = opts.expectedPrice;
    return b;
  }
  // The gift sheet in Quick mode: loads the list, sends straight to the API, reloads the list when it is stale.
  function quickGifts(opts, brief, listPath, sendPath, extraBody) {
    var o = {};
    if (opts.gifts === false) return Promise.resolve(o);
    if (typeof opts.onSendGift !== 'function') {
      o.onSendGift = function (req) { return call('POST', sendPath, Object.assign(giftRequestBody(req), extraBody || {})); };
    }
    var reload = function () { return call('GET', listPath); };
    o._reload = reload;
    if (opts.giftCatalog || (brief && brief.enabled === false)) return Promise.resolve(o);
    return reload().then(function (cat) { o.giftCatalog = cat; return o; }, function (e) {
      console.warn('[titli] gift list not loaded', e && e.message);
      return o;
    });
  }
  function joinWithGifts(answer, opts, g, extra) {
    var so = sessionOptions(opts, extra);
    if (g.onSendGift) so.onSendGift = g.onSendGift;
    if (g.giftCatalog) so.giftCatalog = g.giftCatalog;
    var userReload = typeof opts.onGiftsReloadNeeded === 'function' ? opts.onGiftsReloadNeeded : null;
    var sessionRef = {};
    so.onGiftsReloadNeeded = function (info) {
      if (userReload) return userReload(info);
      if (!g._reload) return;
      g._reload().then(function (cat) { if (sessionRef.s) sessionRef.s.gifts.setCatalog(cat); }, function () {});
    };
    return join(answer.livekit_url, answer.token, so).then(function (s) { sessionRef.s = s; return s; });
  }

  /**
   * Quick mode entry point (global `TitliVideo`).
   *   init({ appKey, userId, userName?, apiBase?, deviceId? }) -> TitliVideo
   *   setUser(userId, userName?)
   *   config() -> Promise<GET /v1/client/config answer>
   *   startCall({ type, container, maxDurationSeconds?, metadata?, onCreated?(call), ...TitliCall.join options })
   *     -> Promise<TitliSession> with session.callId and session.call (the create answer). onCreated runs as soon as
   *     the call exists, before the media connects (show or send the call id there)
   *   joinCall(callId, { role?: 'user'|'host', container, name?, ...TitliCall.join options }) -> Promise<TitliSession>
   *   calls, liveHosts, liveStreams, gifts: the client routes (see below)
   * `join(url, token, opts)` is TitliCall.join: a token minted by your server still works after init.
   */
  var TitliVideo = {
    VERSION: VERSION,
    DEFAULT_API_BASE: DEFAULT_API_BASE,
    join: join,
    /** Starts Quick mode. Extra options for tests and special set-ups: fetch, storage, sleep. */
    init: function (opts) {
      client = new QuickClient(opts);
      return TitliVideo;
    },
    /** Switches the signed-in user (e.g. after your app's login). */
    setUser: function (userId, userName) {
      var c = need();
      c.userId = checkUserId(userId);
      c.userName = userName != null ? String(userName) : null;
      return TitliVideo;
    },
    get initialized() { return !!client; },
    get userId() { return client ? client.userId : null; },
    get userName() { return client ? client.userName : null; },
    get deviceId() { return client ? client.deviceId : null; },
    get apiBase() { return client ? client.apiBase : null; },
    /** The low-level client (headers(), request(method, path, body, query)), or null before init. */
    get client() { return client; },
    /** What the project allows: GET /v1/client/config. */
    config: function () { return call('GET', '/v1/client/config'); },

    /** Creates a call and joins it as the caller (role user, the payer). */
    startCall: function (opts) {
      opts = opts || {};
      return TitliVideo.calls.create(opts).then(function (created) {
        var id = created.id || created.call_id;
        if (typeof opts.onCreated === 'function') {
          try { opts.onCreated(created); } catch (e) { console.warn('[titli] onCreated threw', e); }
        }
        return TitliVideo.joinCall(id, Object.assign({}, opts, { role: 'user' })).then(function (s) {
          s.call = created;
          return s;
        });
      });
    },
    /** Joins an existing call: mints this user's token and connects. */
    joinCall: function (callId, opts) {
      opts = opts || {};
      if (!callId) return Promise.reject(new TitliVideoError('INVALID_ARGUMENT', 'joinCall needs a callId.'));
      return TitliVideo.calls.token(callId, { role: opts.role || 'user', name: opts.name, ttlSeconds: opts.ttlSeconds }).then(function (t) {
        joinUrl(t, 'token');
        var so = sessionOptions(opts, { mode: opts.mode || 'call', endUserId: opts.endUserId || need().userId });
        return join(t.livekit_url, t.token, so).then(function (s) {
          s.callId = t.call_id || callId;
          s.tokenAnswer = t;
          return s;
        });
      });
    },

    calls: {
      /** POST /v1/client/calls. opts: { type: 'audio'|'video', maxDurationSeconds?, metadata? } */
      create: function (opts) {
        var b = snake(opts, SESSION_KEYS.concat(['role', 'name', 'ttlSeconds']));
        if (!b.type) b.type = 'video';
        try { withUser(b, 'payer_end_user_id'); } catch (e) { return Promise.reject(e); }
        return call('POST', '/v1/client/calls', b);
      },
      /** POST /v1/client/calls/{id}/tokens. opts: { role?: 'user'|'host', name?, ttlSeconds? } -> { token, livekit_url, ... } */
      token: function (callId, opts) {
        var b = snake(opts);
        if (b.name == null && client && client.userName) b.name = client.userName;
        try { withUser(b, 'end_user_id'); } catch (e) { return Promise.reject(e); }
        return call('POST', '/v1/client/calls/' + seg(callId) + '/tokens', b);
      },
      get: function (callId) { return call('GET', '/v1/client/calls/' + seg(callId)); },
      end: function (callId) { return call('POST', '/v1/client/calls/' + seg(callId) + '/end', {}); },
      /** This user's own calls. query: { status?, limit?, before? } */
      list: function (query) { return call('GET', '/v1/client/calls', null, query); },
      /** The creator only. */
      removeParticipant: function (callId, participantId) { return call('POST', '/v1/client/calls/' + seg(callId) + '/participants/' + seg(participantId) + '/remove', {}); },
      muteParticipant: function (callId, participantId) { return call('POST', '/v1/client/calls/' + seg(callId) + '/participants/' + seg(participantId) + '/mute', {}); },
    },

    liveHosts: {
      hosts: function (query) { return call('GET', '/v1/client/live-hosts/hosts', null, query); },
      host: function (hostRef) { return call('GET', '/v1/client/live-hosts/hosts/' + seg(hostRef)); },
      directHosts: function (query) { return call('GET', '/v1/client/live-hosts/direct-hosts', null, query); },
      /** Creates a Live Hosts call only (no media): POST /v1/client/live-hosts/calls. */
      create: function (opts) {
        var b = snake(opts, SESSION_KEYS);
        if (b.end_user_name == null && client && client.userName) b.end_user_name = client.userName;
        try { withUser(b, 'end_user_id'); } catch (e) { return Promise.reject(e); }
        return call('POST', '/v1/client/live-hosts/calls', b);
      },
      /**
       * Creates a call with a host and connects into `container`. opts: { hostRef?, type?, listing?: 'auto'|'direct',
       * maxCostPerMinute?, container, ...TitliCall.join options }. The gift button works without onSendGift.
       */
      startCall: function (opts) {
        opts = opts || {};
        return TitliVideo.liveHosts.create(opts).then(function (a) {
          joinUrl(a, 'Live Hosts call');
          var id = a.call_id || a.id;
          return quickGifts(opts, a.gifts, '/v1/client/gifts', '/v1/client/live-hosts/calls/' + seg(id) + '/gifts').then(function (g) {
            return joinWithGifts(a, opts, g, { mode: 'call', endUserId: need().userId });
          }).then(function (s) { s.callId = id; s.call = a; return s; });
        });
      },
      get: function (callId) { return call('GET', '/v1/client/live-hosts/calls/' + seg(callId)); },
      end: function (callId) { return call('POST', '/v1/client/live-hosts/calls/' + seg(callId) + '/end', {}); },
      list: function (query) { return call('GET', '/v1/client/live-hosts/calls', null, query); },
      /** opts: { clientRequestId?, expectedPrice? } (a new clientRequestId per gift; reuse it only to retry the same gift) */
      sendGift: function (callId, giftId, count, opts) {
        return call('POST', '/v1/client/live-hosts/calls/' + seg(callId) + '/gifts', sendGiftBody(giftId, count, opts));
      },
    },

    liveStreams: {
      list: function (query) { return call('GET', '/v1/client/live-streams', null, query); },
      gifts: function () { return call('GET', '/v1/client/live-streams/gifts'); },
      /** Joins as a viewer without media: POST /v1/client/live-streams/{ref}/join. */
      join: function (ref, opts) {
        var b = snake(opts, SESSION_KEYS);
        if (b.name == null && client && client.userName) b.name = client.userName;
        try { withUser(b, 'end_user_id'); } catch (e) { return Promise.reject(e); }
        return call('POST', '/v1/client/live-streams/' + seg(ref) + '/join', b);
      },
      /**
       * Joins and connects as a viewer into `container` (the viewer UI of TitliCall.join, mode 'viewer'). Leaving
       * (the close button or session.leave()) also tells the API. The gift button works without onSendGift.
       */
      watch: function (ref, opts) {
        opts = opts || {};
        return TitliVideo.liveStreams.join(ref, opts).then(function (a) {
          joinUrl(a, 'live stream join');
          var uid = need().userId;
          return quickGifts(opts, a.gifts, '/v1/client/live-streams/gifts', '/v1/client/live-streams/' + seg(ref) + '/gifts', { end_user_id: uid }).then(function (g) {
            var userEnd = opts.onDisconnected;
            var o = Object.assign({}, opts, {
              onDisconnected: function (info) {
                TitliVideo.liveStreams.leave(ref).catch(function () {});
                if (typeof userEnd === 'function') userEnd(info);
              },
            });
            if (!o.title && a.stream && a.stream.host && a.stream.host.name) o.title = a.stream.host.name;
            return joinWithGifts(a, o, g, { mode: 'viewer', endUserId: uid });
          }).then(function (s) { s.streamRef = ref; s.joinAnswer = a; return s; });
        });
      },
      token: function (ref) { return call('POST', '/v1/client/live-streams/' + seg(ref) + '/token', withUserSafe({}, 'end_user_id')); },
      leave: function (ref) { return call('POST', '/v1/client/live-streams/' + seg(ref) + '/leave', withUserSafe({}, 'end_user_id')); },
      comments: function (ref, query) { return call('GET', '/v1/client/live-streams/' + seg(ref) + '/comments', null, query); },
      /** opts: { clientId? } */
      comment: function (ref, text, opts) {
        var b = withUserSafe({ text: String(text == null ? '' : text) }, 'end_user_id');
        if (opts && opts.clientId) b.client_id = opts.clientId;
        return call('POST', '/v1/client/live-streams/' + seg(ref) + '/comments', b);
      },
      sendGift: function (ref, giftId, count, opts) {
        return call('POST', '/v1/client/live-streams/' + seg(ref) + '/gifts', withUserSafe(sendGiftBody(giftId, count, opts), 'end_user_id'));
      },
      report: function (ref, reason, details) {
        var b = withUserSafe({ reason: String(reason || '') }, 'end_user_id');
        if (details) b.details = String(details);
        return call('POST', '/v1/client/live-streams/' + seg(ref) + '/report', b);
      },
    },

    gifts: {
      /** The gift list: GET /v1/client/gifts (parse it with TitliCall.parseGiftCatalog). */
      list: function () { return call('GET', '/v1/client/gifts'); },
      /** This user's own gift history. */
      history: function (query) { return call('GET', '/v1/client/gifts/sends', null, query); },
      get: function (sendId) { return call('GET', '/v1/client/gifts/sends/' + seg(sendId)); },
    },
  };
  // Like withUser, but leaves the body alone before init (the request then rejects with NOT_INITIALIZED).
  function withUserSafe(body, key) {
    if (client && body[key] == null) body[key] = client.userId;
    return body;
  }

  return {
    VERSION: VERSION,
    LIVE_TOPIC: LIVE_TOPIC,
    LIVE_HOST_IDENTITY: LIVE_HOST_IDENTITY,
    DEFAULT_STRINGS: DEFAULT_STRINGS,
    join: join,
    parseToken: parseToken,
    isViewerToken: isViewerToken,
    parseLiveEvent: parseLiveEvent,
    GIFT_MAX_COUNT: GIFT_MAX_COUNT,
    GIFT_ERROR_CODES: GIFT_ERROR_CODES,
    TitliGifts: TitliGifts,
    TitliGiftError: TitliGiftError,
    parseGift: parseGift,
    parseGiftCatalog: parseGiftCatalog,
    giftErrorCode: giftErrorCode,
    giftRequestBody: giftRequestBody,
    formatGiftPrice: formatGiftPrice,
    endUserOfIdentity: endUserOfIdentity,
    newClientRequestId: newClientRequestId,
    TitliVideo: TitliVideo,
    TitliVideoError: TitliVideoError,
    QuickClient: QuickClient,
    DEFAULT_API_BASE: DEFAULT_API_BASE,
  };
});
