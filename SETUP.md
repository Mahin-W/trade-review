# Setting up Trade Review

A Cloudflare Worker where Claude researches markets and drafts trade
proposals, and **only your passkey approval** can request a live broker order.
Claude has no execution capability: every tool it holds returns
`canExecute: false`.

Expect 30–45 minutes. **Start on paper trading.** Only move to a live account
once you have watched a full day of proposals and understand what gets blocked
and why.

## What you need

| | |
|---|---|
| Cloudflare account | free plan is enough (Workers + D1) |
| Alpaca account | paper to start; live later if you choose |
| Claude Pro/Max | for the scheduled research tasks |
| Node.js 20+ | `node --version` |
| A phone | passkey approval and push notifications |

## 1. Clone and install

```bash
git clone https://github.com/<you>/trade-review.git
cd trade-review/cloud-review
npm install
```

## 2. Create the D1 database

```bash
npx wrangler login
npx wrangler d1 create trade-review
```

Copy `wrangler.example.jsonc` to `wrangler.jsonc`, then fill in the
`database_id` the command printed, your Cloudflare `account_id`
(`npx wrangler whoami`), and set `APP_ORIGIN` to the URL your Worker will have
(`https://trade-review.<your-subdomain>.workers.dev`).

`wrangler.jsonc` is gitignored so your own identifiers never get committed.

Set `LIVE_TRADING_ENABLED` to `"false"` until you have finished reading
[Going live](#7-going-live).

## 3. Apply migrations

```bash
npx wrangler d1 migrations apply trade-review --remote
```

## 4. Add secrets

Copy `.env.example` to `.env` for your own reference, then load each value as a
Worker secret:

```bash
npx wrangler secret put ALPACA_READ_KEY
npx wrangler secret put ALPACA_READ_SECRET
npx wrangler secret put ALPACA_READ_MODE
npx wrangler secret put ALPACA_EXPECTED_ACCOUNT_ID
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
```

Generate the VAPID pair with `npx web-push generate-vapid-keys`. Find your
Alpaca account UUID in the Alpaca dashboard, or via `/v2/account`.

## 5. Verify, then deploy

Never deploy without this passing — the test suite is the main safety net:

```bash
npm test              # unit tests
npm run test:runtime  # isolated workerd + D1 runtime checks
npm run verify:release
npm run deploy
```

## 6. Enrol your phone

1. Open the Worker URL on your phone and add it to the Home Screen.
2. Register a passkey. This is the only thing that can approve an order.
3. Enable notifications and send a test.
4. On iOS, turn on **Time Sensitive** for the app, and allow it through any
   Focus mode — otherwise approval prompts are silently withheld.

## 7. Connect Claude

Add a **custom connector** in Claude settings pointing at:

```
https://trade-review.<your-subdomain>.workers.dev/mcp/research
```

Then create scheduled tasks using the prompts in
[`cloud-review/integrations/`](cloud-review/integrations/):

| prompt file | schedule |
|---|---|
| `claude-morning-instructions.txt` | weekdays 09:00 ET — premarket brief, no cards |
| `claude-intraday-instructions.txt` | weekdays hourly 10:00–15:00 ET — may draft cards |

Replace `{{SCHEDULED_HOUR}}` with the hour for each task. Set the task's
permission to allow its tools, or every run will stall waiting for approval
that never comes.

## 8. Going live

Live trading stays off until you deliberately enable it:

1. Set `LIVE_TRADING_ENABLED` to `"true"` and redeploy.
2. Complete the explicit cash-only activation in the app.
3. Approve one small order and watch it end to end.

Review the risk limits in `cloud-review/src/live-risk.mjs` **before** enabling.
They are deliberately conservative and encode real decisions:

| setting | meaning |
|---|---|
| `grossPercent` | ceiling on total stock exposure |
| `namePercent` | most of the account any one position may become |
| `sectorPercent` | per-sector ceiling |
| `dailyTurnoverPercent` | how much Claude may churn per day |
| `maxQuoteSpreadPercent` | refuses to trade on a wide quote |
| `openDelayMinutes` / `closeBufferMinutes` | avoids the open and close |

## How it actually works

```
Claude (scheduled task)
  → MCP connector (9 tools, canExecute:false)
  → Worker saves a research report and may draft a proposal card
  → push notification to your phone
  → YOU approve with a passkey
  → Worker re-checks live quote, cash and risk, then submits to Alpaca
```

Claude never approves, submits, cancels or modifies an order. An approval
authorises one exact order and nothing else. If the market moves between
drafting and your approval, the order is refused rather than filled at a price
you did not agree to — this is normal and is the system working.

## Caveats worth knowing

- Market data is Alpaca's **IEX** feed: one exchange. Quotes on thin names and
  odd lots are routinely minutes old and widely spread.
- A protective stop is placed *after* a confirmed fill, so there is a brief
  unprotected gap. Stops are regular-session stop-market orders: no overnight
  trigger, slippage possible, no guaranteed fill.
- Alpaca cannot place stop orders on fractional shares, which is why buys are
  whole-share only.
- Nothing here is financial advice, and no part of it predicts returns.
