// Gifts, your server's side: the gift list for your app, and sending a gift in a call with a Titli host or in a
// live stream. Zero dependencies (Node 20+). Reference: https://videosdk.titliapp.com/docs/gifts.
// Run:  TITLI_KEY_ID=tk_... TITLI_KEY_SECRET=ts_... [TITLI_WEBHOOK_SECRET=whsec_...] node gifts-server.js   (:8788)
//
//   GET  /gifts                           -> the list for the app (your prices; never your cost or what you keep)
//   POST /calls/<call_id>/gifts           -> body { gift_id, count, client_request_id, expected_price }
//   POST /live-streams/<stream_ref>/gifts -> the same body
//   POST /webhooks/titli                  -> gift.sent / gift.failed from us (set this URL in the console)
//
// When does YOUR user get their money back? Only in these three cases:
//   1. our answer carries `refunded: true` (we had debited you and returned it: the gift did not arrive);
//   2. our answer is a refusal before any debit (giftRefusedBeforeDebit: a 4xx with gifts_disabled,
//      gift_unavailable, gift_price_changed, gift_host_unavailable, gift_not_in_session, insufficient_balance,
//      invalid_request or invalid_client_request_id);
//   3. the `gift.failed` webhook arrives for that client_request_id.
// Never on gift_idempotency_conflict: that client_request_id belongs to an earlier gift, and that gift stands. This
// server refuses such a request itself, before it charges anything (chargeUser).
// In every other case (202 pending, 429, 5xx, a timeout) the gift may still be delivered and billed: KEEP the
// payment and repeat the request with the SAME client_request_id, or wait for gift.sent / gift.failed.
//
// This example trusts an `x-user-id` header. In your server, take the user from your own session instead, and check
// that the call or the viewer session is theirs.
import http from 'node:http';
import { TitliClient, TitliError, giftsForApp, giftErrorForApp, giftRefusedBeforeDebit, verifyWebhook } from 'titli-video-sdk/server';

const titli = new TitliClient({ baseUrl: process.env.TITLI_API_URL || 'https://api-videosdk.titliapp.com', keyId: process.env.TITLI_KEY_ID, keySecret: process.env.TITLI_KEY_SECRET });
const webhookSecret = process.env.TITLI_WEBHOOK_SECRET || null;

// Stand-ins for YOUR wallet, keyed by client_request_id. A retry of the same gift must never charge twice, and a
// client_request_id that was used for another gift must be refused (chargeUser answers false).
const charged = new Map();
async function chargeUser(userId, clientRequestId, what, amount) {
  const had = charged.get(clientRequestId);
  if (had) return had.userId === userId && had.what === what;
  charged.set(clientRequestId, { userId, what, amount, state: 'held' });
  return true;
}
async function keep(clientRequestId) { const c = charged.get(clientRequestId); if (c) c.state = 'final'; }
async function giveBack(clientRequestId) { const c = charged.get(clientRequestId); if (c && c.state !== 'final') charged.delete(clientRequestId); }

let cache = { at: 0, list: null };
async function giftList() {
  if (!cache.list || Date.now() - cache.at > 60_000) cache = { at: Date.now(), list: await titli.gifts() };
  return cache.list;
}

// For a charge that stayed "held" and was never repeated by the app (run it from a timer or a job): ask us.
// sent -> keep; refused -> give back; no such send -> it never reached us, nothing was debited: give back;
// pending -> ask again later (gift.sent or gift.failed will also tell you).
export async function settle(clientRequestId) {
  const { data } = await titli.giftSends({ client_request_id: clientRequestId, limit: 1 });
  const send = data[0];
  if (send?.status === 'sent') return keep(clientRequestId);
  if (!send || send.status === 'refused' || send.status === 'refunded') return giveBack(clientRequestId);
}

// The sentences your user sees when THIS server refuses a request itself (our own answers carry user_message and
// user_message_hi already). English and Hindi; the SDKs show the Hindi one when the app runs in Hindi.
const SAY = {
  failed: { user_message: 'This gift could not be sent. Please try again later.', user_message_hi: 'यह गिफ्ट नहीं भेजा जा सका। कृपया थोड़ी देर बाद फिर कोशिश करें।' },
  gone: { user_message: 'This gift is not available any more. Please pick another one.', user_message_hi: 'यह गिफ्ट अब उपलब्ध नहीं है। कृपया कोई और गिफ्ट चुनें।' },
  priceChanged: { user_message: 'The price of this gift has changed. Please check it and try again.', user_message_hi: 'इस गिफ्ट की कीमत बदल गई है। कृपया देखकर फिर कोशिश करें।' },
  signIn: { user_message: 'Please sign in again.', user_message_hi: 'कृपया दोबारा साइन इन करें।' },
};
const fail = (res, status, code, say, extra = {}) => json(res, status, { error: { code, ...say, ...extra } });

const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
const readRaw = async (req) => { let raw = ''; for await (const c of req) raw += c; return raw; };

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');

    // The outcome of a send that was "pending", from us. Verify the signature on the RAW body first.
    if (req.method === 'POST' && url.pathname === '/webhooks/titli') {
      const raw = await readRaw(req);
      if (!webhookSecret || !verifyWebhook(raw, req.headers['titli-signature'], webhookSecret)) return json(res, 401, {});
      const ev = JSON.parse(raw);
      if (ev.event === 'gift.sent') await keep(ev.data.gift.client_request_id);
      // gift.failed: { gift, refunded: true }. The gift was not delivered and your cost is back: refund your user.
      if (ev.event === 'gift.failed') await giveBack(ev.data.gift.client_request_id);
      return json(res, 200, {});
    }

    const userId = req.headers['x-user-id'];
    if (!userId) return fail(res, 401, 'unauthorized', SAY.signIn);

    if (req.method === 'GET' && url.pathname === '/gifts') return json(res, 200, giftsForApp(await giftList()));

    const m = url.pathname.match(/^\/(calls|live-streams)\/([^/]+)\/gifts$/);
    if (req.method === 'POST' && m) {
      const raw = await readRaw(req);
      const { gift_id, count = 1, client_request_id, expected_price } = raw ? JSON.parse(raw) : {};
      const list = await giftList();
      // Check the count before you charge anything: a whole number from 1 to the list's max_count.
      if (!client_request_id || !Number.isInteger(count) || count < 1 || count > (list.max_count || 99)) return fail(res, 400, 'invalid_request', SAY.failed);
      const gift = list.gifts.find((g) => g.gift_id === gift_id && !g.hidden);
      if (!gift) { cache.at = 0; return fail(res, 400, 'gift_unavailable', SAY.gone); }

      // 1. The price is the one of YOUR list on YOUR server, never a number the app sent. If the app showed
      //    another price, nothing is charged: it shows the new price and the user confirms.
      const price = gift.price;
      if (expected_price != null && Number(expected_price) !== price) return fail(res, 409, 'gift_price_changed', SAY.priceChanged, { price });

      // 2. Take that price from YOUR user (once per client_request_id). The same ID for another gift, count, call
      //    or live is refused here, before anything is charged or sent; nothing is given back for it.
      const what = `${m[1]}/${m[2]}/${gift_id}/${count}`;
      if (!(await chargeUser(userId, client_request_id, what, price * count))) return fail(res, 409, 'gift_idempotency_conflict', SAY.failed);
      try {
        // 3. Ask us to send it, always with expected_price = the price you charged, and with the app's
        //    client_request_id unchanged, so a retry is never sent or billed twice.
        const args = { giftId: gift_id, count, clientRequestId: client_request_id, expectedPrice: price };
        const sent = m[1] === 'calls' ? await titli.sendCallGift(m[2], args) : await titli.sendLiveStreamGift(m[2], { ...args, endUserId: userId });
        // "sent": final. "pending" (202): your cost stays held until gift.sent or gift.failed; keep the charge.
        if (sent.status === 'sent') await keep(client_request_id);
        return json(res, sent.status === 'pending' ? 202 : 200, { id: sent.id, status: sent.status, gift_id: sent.gift_id, count: sent.count });
      } catch (e) {
        // No answer at all (network, timeout): unknown. Keep the charge; the app repeats with the same id.
        if (!(e instanceof TitliError)) { console.error(e); return fail(res, 502, 'unknown', SAY.failed); }
        if (e.error.refunded === true || giftRefusedBeforeDebit(e)) {
          // Not delivered and nothing stays debited from your balance: give your user the money back.
          await giveBack(client_request_id);
          if (e.code === 'gift_unavailable' || e.code === 'gift_price_changed') cache.at = 0; // the list changed
        }
        // Otherwise (429, 5xx without "refunded"): the gift may still be delivered and billed. The charge stays;
        // the app repeats with the SAME client_request_id, and settle() covers the case where it never does.
        return json(res, e.status, giftErrorForApp(e), e.retryAfter ? { 'Retry-After': String(e.retryAfter) } : {});
      }
    }
    fail(res, 404, 'not_found', SAY.failed);
  } catch (e) {
    console.error(e);
    fail(res, 502, 'unknown', SAY.failed);
  }
}).listen(Number(process.env.PORT || 8788), () => console.log('gifts example server on :' + (process.env.PORT || 8788)));
