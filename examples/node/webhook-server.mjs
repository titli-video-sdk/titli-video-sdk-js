// Minimal webhook receiver. Verifies Titli-Signature on the RAW body before trusting anything.
// Run:  TITLI_WEBHOOK_SECRET=whsec_... node webhook-server.js   (then set the URL in the console)
import http from 'node:http';
import { verifyWebhook, verifyReceipt } from 'titli-video-sdk/server';

const secret = process.env.TITLI_WEBHOOK_SECRET;
if (!secret) { console.error('Set TITLI_WEBHOOK_SECRET'); process.exit(1); }
let publicKeyPem = null; // fetch once from GET /v1/receipts/public-key and cache it

// Reusable middleware shape: (req, rawBody) => event | throws
export function titliWebhook(req, rawBody) {
  if (!verifyWebhook(rawBody, req.headers['titli-signature'], secret)) {
    const e = new Error('bad signature');
    e.status = 401;
    throw e;
  }
  return JSON.parse(rawBody);
}

const seen = new Set(); // dedupe by delivery id; retries and replays reuse the same id

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let ev;
    try { ev = titliWebhook(req, raw); } catch (e) { res.writeHead(e.status || 400).end(); return; }
    res.writeHead(200).end('ok'); // answer fast; do slow work after
    if (seen.has(ev.id)) return;
    seen.add(ev.id);
    switch (ev.event) {
      case 'call.started':
        console.log('call connected', ev.data.call_id, 'payer', ev.data.payer_end_user_id);
        break;
      case 'call.ended': {
        const ok = publicKeyPem ? verifyReceipt(ev.data.receipt, ev.data.receipt_signature, publicKeyPem) : 'public key not loaded';
        console.log('call ended', ev.data.call.id, ev.data.call.end_reason, 'amount', ev.data.call.amount, 'receipt valid:', ok);
        break;
      }
      case 'participant.joined':
      case 'participant.left':
        console.log(ev.event, ev.data.end_user_id, ev.data.call_id);
        break;
      case 'gift.sent': // also for a gift that was "pending" first: keep your user's payment
        console.log('gift sent', ev.data.gift.id, ev.data.gift.client_request_id, 'cost', ev.data.gift.cost);
        break;
      case 'gift.failed': // a "pending" gift was refused: your cost is back (refunded: true), give your user the money back
        console.log('gift failed', ev.data.gift.id, ev.data.gift.client_request_id, 'refunded', ev.data.refunded);
        break;
      case 'balance.low':
        console.log('balance low:', ev.data.balance, 'threshold', ev.data.threshold);
        break;
      default:
        console.log('event', ev.event);
    }
  });
}).listen(Number(process.env.PORT || 8080), () => console.log('webhook receiver on', process.env.PORT || 8080));

const apiBase = process.env.TITLI_API_URL || 'https://api-videosdk.titliapp.com';
fetch(apiBase + '/v1/receipts/public-key').then((r) => r.json()).then((j) => { publicKeyPem = j.public_key_pem; }).catch(() => {});
