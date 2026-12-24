# Changelog

## 0.3.0

- New: `titli-video-sdk/astro`, a typed Node.js client for the Titli Astro API (server to server, project key):
  `TitliAstro` with `chart`, `chartVargas`, `chartAshtakavarga`, `chartSensitivity`, `dashaVimshottari`,
  `dashaVimshottariChildren`, `doshasManglik`, `yogas`, `panchangMonth` and a generic `call(route, body)`;
  `TitliAstroError`; automatic `Idempotency-Key`, retries of 429/502/503/504 with the same key honouring
  `Retry-After`, per-call timeout. Also exported from `titli-video-sdk/server`.
- Request and answer types for every Astro route, generated from the published OpenAPI
  (`scripts/gen-astro-types.mjs`).

## 0.2.0

- First release on npm. One package for both halves of a web integration:
  - `titli-video-sdk` (browser, also on jsDelivr / unpkg as `titli-call.js`): `TitliCall.join(url, token, options)`
    for calls and Live Streams viewer mode, live events, gifts (`session.gifts`, gift button and sheet).
  - `titli-video-sdk/server` (Node.js 20+, zero dependencies): `TitliClient` for the REST API (calls, tokens,
    participants, usage, receipts, Live Streams, gifts), `verifyWebhook`, `verifyReceipt`, `giftsForApp`,
    `giftErrorForApp`, `giftRefusedBeforeDebit`.
- TypeScript types for both entry points.
- Before 0.2.0 the same files were handed out as a download to copy into your project.
