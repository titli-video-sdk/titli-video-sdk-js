# Titli Video SDK REST examples (curl)

```sh
API=https://api-videosdk.titliapp.com
AUTH="$TITLI_KEY_ID:$TITLI_KEY_SECRET"   # keep these on your server
```

Account, balance and rate card

```sh
curl -s -u "$AUTH" $API/v1/me
curl -s -u "$AUTH" $API/v1/balance
```

Pre-call check for an end user (free seconds, can the call start?)

```sh
curl -s -u "$AUTH" $API/v1/end-users/user_1001
```

Create a call (`type` is `audio` or `video`)

```sh
curl -s -u "$AUTH" -H 'Content-Type: application/json' \
  -d '{"type":"video","payer_end_user_id":"user_1001","max_duration_seconds":600,"metadata":{"order":"123"}}' \
  $API/v1/calls
# -> 201 { "id": "<call_id>", "status": "created", "type": "video", "room": "tvs_…", "livekit_url": "wss://…", … }
CALL_ID=<the id from the answer>
```

`max_duration_seconds` (10 to 86400) and `metadata` (under 1 KB) are optional.

Mint a token for each participant (`role` is `user` or `host`; optional `ttl_seconds`, 30 to your project's limit,
normally 3600, default 600)

```sh
curl -s -u "$AUTH" -H 'Content-Type: application/json' \
  -d '{"end_user_id":"user_1001","role":"user","name":"Ravi"}' $API/v1/calls/$CALL_ID/tokens
curl -s -u "$AUTH" -H 'Content-Type: application/json' \
  -d '{"end_user_id":"host_42","role":"host","name":"Asha"}' $API/v1/calls/$CALL_ID/tokens
# -> 201 { "token": "eyJ…", "livekit_url": "wss://…", "room": "tvs_…", "call_id": "…", "identity": "host_42",
#          "role": "host", "type": "video", "expires_at": "…", "end_user_is_new": false,
#          "payer_end_user_id": "user_1001", "payer_free_seconds_available": 0, "max_video_resolution": "720p" }
```

Send each person their `token` and the `livekit_url`; the app joins with them. `expires_at` is the last moment the
token can be used to join, not the end of the call. `max_video_resolution` is `null` for audio calls, whose tokens can
publish the microphone only.

Errors are JSON, `{ "error": { "code": "…", "message": "…" } }`. The ones you meet first: `401 unauthorized` (wrong
key), `402 insufficient_balance` or `project_cap_reached`, `409 call_ended` (a token for a call that has ended: create
a new call), `429 concurrency_limit`.

Look up, moderate and end

```sh
curl -s -u "$AUTH" $API/v1/calls/$CALL_ID
curl -s -u "$AUTH" -X POST $API/v1/calls/$CALL_ID/participants/host_42/mute
curl -s -u "$AUTH" -X POST $API/v1/calls/$CALL_ID/participants/user_1001/remove
curl -s -u "$AUTH" -X POST $API/v1/calls/$CALL_ID/end
```

Receipt and usage

```sh
curl -s -u "$AUTH" $API/v1/calls/$CALL_ID/receipt
curl -s $API/v1/receipts/public-key
curl -s -u "$AUTH" "$API/v1/calls?status=ended&limit=20"
curl -s -u "$AUTH" "$API/v1/usage?from=2026-11-01&to=2026-12-01"   # "to" is exclusive: this covers all of November
```

Gifts (in a Live Hosts call or a live stream; see [Gifts docs](https://videosdk.titliapp.com/docs/gifts))

```sh
# Your gift list: per gift your cost, your price and what you keep. Give your app the gifts with `price` only.
curl -s -u "$AUTH" $API/v1/gifts

# Your own price for one gift (never below its Gift list price, `min_price`), or hide it
curl -s -u "$AUTH" -X PUT -H 'Content-Type: application/json' -d '{"price":150}' $API/v1/gifts/$GIFT_ID
curl -s -u "$AUTH" -X PUT -H 'Content-Type: application/json' -d '{"hidden":true}' $API/v1/gifts/$GIFT_ID

# Send one in a connected Live Hosts call. client_request_id is your unique ID for this gift: a retry with the
# same ID is never charged twice.
curl -s -u "$AUTH" -H 'Content-Type: application/json' \
  -d '{"gift_id":"'$GIFT_ID'","count":1,"client_request_id":"'$(uuidgen)'","expected_price":150}' \
  $API/v1/live-hosts/calls/$LH_CALL_ID/gifts
# -> 201 { "id": "…", "object": "gift", "status": "sent", "cost": 60, "price": 150, "you_keep": 90, "balance": …, … }

# Send one in a live stream, for one of your viewers
curl -s -u "$AUTH" -H 'Content-Type: application/json' \
  -d '{"end_user_id":"user_1001","gift_id":"'$GIFT_ID'","count":1,"client_request_id":"'$(uuidgen)'","expected_price":150}' \
  $API/v1/live-streams/$STREAM_REF/gifts

# The gifts you sent
curl -s -u "$AUTH" "$API/v1/gifts/sends?limit=20"
```
