// End-to-end server flow: check the caller, create a call, mint two tokens, end it, fetch the signed receipt.
// Run:  TITLI_KEY_ID=tk_... TITLI_KEY_SECRET=ts_... node example-flow.js
import { TitliClient, verifyReceipt } from 'titli-video-sdk/server';

const titli = new TitliClient({
  baseUrl: process.env.TITLI_API_URL || 'https://api-videosdk.titliapp.com',
  keyId: process.env.TITLI_KEY_ID,
  keySecret: process.env.TITLI_KEY_SECRET,
});

const caller = process.argv[2] || 'user_1001'; // your app's id for the paying user
const host = process.argv[3] || 'host_42';      // your app's id for the host

// 1. Pre-call check: free seconds for this caller and whether the account can pay.
const eu = await titli.endUser(caller);
console.log(`caller ${caller}: new=${eu.is_new}, free seconds=${eu.free_seconds_available}, can start=${eu.can_start_call}`);
if (!eu.can_start_call) {
  console.log('Balance is zero and the caller has no free seconds. Recharge in the console.');
  process.exit(1);
}

// 2. Create the call. max_duration_seconds lets you cap the call to what the caller can afford in your app.
const call = await titli.createCall({ type: 'video', payerEndUserId: caller, maxDurationSeconds: 600, metadata: { your_ref: 'order-123' } });
console.log('call', call.id, call.status, 'rate/min', call.rate_per_minute);

// 3. One token per participant. Send each token + livekit_url to that person's app.
const callerToken = await titli.token(call.id, { endUserId: caller, role: 'user', name: 'Ravi' });
const hostToken = await titli.token(call.id, { endUserId: host, role: 'host', name: 'Asha' });
console.log('livekit_url', callerToken.livekit_url);
console.log('caller token expires', callerToken.expires_at, '| host token expires', hostToken.expires_at);

// ... the two apps join with these values: TitliCall.join (iOS, Android, React Native), TitliCall.connect (Flutter)
//     or livekit-client room.connect(livekit_url, token) in the browser. Tokens can be used to join for 10 minutes
//     by default (ttlSeconds), so mint them right before the apps join ...
if (process.env.WAIT_SECONDS) await new Promise((r) => setTimeout(r, Number(process.env.WAIT_SECONDS) * 1000));

// 4. End the call when your app decides it is over (the server also ends it when everyone leaves,
//    when your balance reaches zero, or at max_duration_seconds).
const ended = await titli.endCall(call.id);
console.log('ended', ended.status, ended.end_reason, `billed ${ended.billed_minutes} min = ${ended.amount} (your account currency)`);

// 5. Signed receipt, for disputes. Verify it with the public key.
const { receipt, signature } = await titli.receipt(call.id);
const { public_key_pem } = await titli.publicKey();
console.log('receipt valid:', verifyReceipt(receipt, signature, public_key_pem));
