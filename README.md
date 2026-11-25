# Trade Review

Claude researches markets on a schedule and drafts trade proposals. **Only an
owner passkey approval can request a live broker order.** Claude holds no
execution capability: every tool it is given returns `canExecute: false`, and
it can never approve, submit, cancel or modify an order.

Runs on Cloudflare Workers and D1 against an Alpaca brokerage account.

## How it works

```
Claude (scheduled task)
  → MCP connector: 9 tools, canExecute:false
  → Worker saves a research report, may draft a proposal card
  → push notification to your phone
  → YOU approve with a passkey
  → Worker re-checks the live quote, cash and risk, then submits one exact order
```

A notification never approves anything. An approval authorises one exact order
and nothing else. If the market moves between drafting and your approval, the
order is **refused** rather than filled at a price you did not agree to — that
is the system working, not a failure.

## Getting started

**[SETUP.md](SETUP.md)** walks through it: create D1, template your config,
apply migrations, load secrets, deploy, enrol a phone passkey, and connect
Claude's scheduled tasks. Start on Alpaca **paper** trading; live execution
stays off until you deliberately enable it.

## Risk limits

Defined in [`cloud-review/src/live-risk.mjs`](cloud-review/src/live-risk.mjs)
and enforced server-side on every approval. Read them before going live.

| limit | value | meaning |
|---|---|---|
| `grossPercent` | 80% | ceiling on total stock exposure |
| `namePercent` | 35% | most of the account any one position may become |
| `sectorPercent` | 50% | per-sector ceiling |
| `dailyTurnoverPercent` | 20% | how much **Claude** may churn per day; owner-written tickets are outside this |
| `maxQuoteSpreadPercent` | 1% | refuses to trade on a wide quote |
| minimum stop distance | 2% | a buy's protective stop may not sit closer than this to the limit |
| `openDelayMinutes` / `closeBufferMinutes` | 15 / 30 | avoids the open and the close |

A small full exit may cross a wider spread, so a tiny leftover position is not
permanently unsellable. That allowance is sized off the live bid, so a low
limit price cannot disguise a large position as a small one, and drafting
eligibility applies the same rule execution does — otherwise a thin IEX book
reports the shares as unsellable and Claude redrafts exits the server has
already decided to refuse.

The 2% floor (`MIN_STOP_DISTANCE_BASIS_POINTS` in
[`cloud-review/src/trade-intents.mjs`](cloud-review/src/trade-intents.mjs)) only
catches the absurd cases. The real sizing is in the prompts: stop at least two
daily moves below entry, where a daily move is `volatility20d / 15.87`. A stop
inside one daily move only guarantees selling the first dip. The server cannot
verify volatility at approval time, so a 2% stop on a very volatile name would
still pass.

## Repository

| path | |
|---|---|
| `cloud-review/src/` | Worker: risk, trading, research MCP, watchdog, notifications |
| `cloud-review/public/` | owner review UI; `review-contract.js` holds the rules the Worker and browser must agree on |
| `cloud-review/tests/` | 917 tests — the main safety net |
| `cloud-review/integrations/` | the scheduled-task prompts Claude runs |
| `cloud-review/migrations/` | D1 schema |

## Development

```bash
cd cloud-review
npm ci
cp wrangler.example.jsonc wrangler.jsonc
npm test              # unit tests
npm run test:runtime  # isolated workerd + D1 runtime checks
npm run verify:release
```

All three must pass before deploying. CI runs the same on every pull request,
plus a scan that fails the build if a diff contains anything shaped like a
credential.

Values both the Worker and the browser depend on live in
`public/review-contract.js` and are imported by both — never copy one into the
other. Earlier drift between those copies silently hid valid trade cards.

## When a scheduled run fails

Runs are driven by Claude scheduled tasks, each with the Trade Review Research
connector attached. The connector handshake sometimes fails, and a run that
treats an empty tool search as "no tools" loses the whole slot silently. The
prompts therefore retry discovery and then call `get_research_policy` by name
anyway, because a direct call reconnects a connector that discovery missed.

The Worker watches independently: if a slot has no start receipt ten minutes
in, the watchdog raises `RESEARCH_NOT_STARTED` and pushes to your phone. A
missed slot can be recovered with **Run now** on the task, any time within 75
minutes of the hour.

Do **not** move a task earlier than its Eastern hour to dodge the dispatch
delay, even though the scheduling UI suggests it. `start_research_run` refuses
a start before the slot with a 409, so the run would fail outright. Later is
fine.

## Owner review UI

Besides current holdings and pending cards, **Recent fills** lists orders that
actually executed, newest first. Sales triggered by a protective stop are
marked and say plainly that you did not approve them — the stop was authorised
when you approved the buy.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The rule that matters most: **Claude
must never gain execution capability**, and a risk guard is not weakened to
make a test pass.

## Caveats

- Market data is Alpaca's **IEX** feed: one exchange. Quotes on thin names and
  odd lots are routinely minutes old and widely spread.
- A protective stop is placed *after* a confirmed fill, so there is a brief
  unprotected gap. Stops are regular-session stop-market orders: no overnight
  trigger, slippage possible, no guaranteed fill.
- Alpaca cannot place stop orders on fractional shares, so buys are
  whole-share only. Fractional sells are allowed.
- Nothing here is financial advice. No backtest, simulated order or model
  output establishes profitable live trading.
