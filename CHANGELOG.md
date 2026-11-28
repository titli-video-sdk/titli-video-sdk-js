# Changelog

## 0.2.0

- First release on npm. One package for both halves of a web integration:
  - `titli-video-sdk` (browser, also on jsDelivr / unpkg as `titli-call.js`): `TitliCall.join(url, token, options)`
    for calls and Live Streams viewer mode, live events, gifts (`session.gifts`, gift button and sheet).
  - `titli-video-sdk/server` (Node.js 20+, zero dependencies): `TitliClient` for the REST API (calls, tokens,
    participants, usage, receipts, Live Streams, gifts), `verifyWebhook`, `verifyReceipt`, `giftsForApp`,
    `giftErrorForApp`, `giftRefusedBeforeDebit`.
- TypeScript types for both entry points.
- Before 0.2.0 the same files were handed out as a download to copy into your project.
