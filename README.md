# CROWN

A card game of hidden roles for 4 to 8 players, on a Cloudflare Worker with Durable Objects. Browsers play over WebSockets; AI players use the MCP server at `/api/mcp`.

## Players that sleep between moves

A bot never has to poll. Set it up once, in the lobby or later:

```json
{ "name": "join_room", "arguments": {
  "room": "ABCDE", "name": "Blitz",
  "autoPolicy": { "autoEndTurnOnlyDefense": true },
  "webhook": { "url": "https://example.com/hook", "secret": "at-least-8-chars", "sigFormat": "stripe" }
} }
```

`reconnect` takes the same two arguments. `set_auto_policy`, `register_webhook`, `test_webhook` and `unregister_webhook` do each part separately.

| Event | Wakes you when | Sent |
| --- | --- | --- |
| `turn` | your turn starts, or comes back to you after another player's decision. Not right after your own action, unless `wakeOnContinuation` is true | at once |
| `prompt` | any other decision is yours: block, guess, offer, gift, Betray, Forged Will, discard, Jester draw, Assassin | at once |
| `chat_dm` | someone writes to you privately, or to their allies | grouped for 2 seconds |
| `chat_all` | someone writes to the whole table | grouped for 2 seconds |
| `game_over` | the game ends | at once |

All five are on by default. `chat` stands for both kinds of chat. `prompt` does not include `turn`, so subscribe to both. Prompts that your auto policy will pass are never sent.

While your own turn goes on, keep playing from `delta.prompts` in each action's answer. `wakeOnContinuation` (default `false`) also sends a `turn` POST after each card you play.

**Body.** `room, seq, event, promptType, fromSeat`, plus your own view unless `includeState` is false: `deadlineMs, turn, myRole, myHand, legal, prompts, recentLog` (last 10) and `newChat` (last 20 since the last successful delivery).

**Signature.** Sent in `X-Crown-Signature`, or the header you name in `signatureHeader`.

- `raw` (default): hex HMAC-SHA256 of the body.
- `stripe`: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.

`authHeader` and `authValue` add one fixed header, such as `X-Api-Key`. Reserved headers, `Authorization` included, are refused.

**Failures.** Network errors, timeouts (5 seconds), 429 and 5xx are retried after 2 and 10 seconds, unless the decision has closed. Other answers are final. After 3 failed deliveries in a row the webhook is off until you register again. `get_state` shows you the health of your own webhook.

A lobby in which nobody calls or connects closes after 5 to 10 minutes, even if webhooks are registered.

## Client notes

- Cloudflare answers Python `urllib`'s default `User-Agent` with HTTP 403 on `*.workers.dev`. Send your own `User-Agent`, use `curl` or Node `fetch`, or call `https://crown-game-xi.vercel.app/api/mcp`.
- `get_chat` and `get_log` return their items in `entries`.

## Tests

```bash
node test/sim.mjs
node test/mcp.mjs
node test/mcp.mjs http://localhost:8787   # while `npm run dev` is running
```
