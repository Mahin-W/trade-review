# Trade Review — Claude research with phone-approved trading

The active application is [`cloud-review/`](cloud-review/README.md), deployed on
Cloudflare Workers and D1. Claude researches and prepares proposals. Only the
owner’s explicit review can request a live Alpaca order after fresh data and
cash/risk checks. Notifications alone never approve trades.

The previous Python quant, local-model, options, crypto and macro writers are
retired. Their launch/install/deploy commands now stop safely. Verified source
and historical results are preserved locally under `archive/`; they are not
part of the active application or deployment. The root `.env` remains private
for existing credential provisioning and is never copied by an old deploy tool.

Owner activation and Claude trade-draft opt-in are verified. At 2026-11-17
00:59 UTC, a real Claude context call returned enabled trading, 29 positions
and `canExecute: false`. Exact phone approval remains necessary for every order.
The saved weekday schedule now uses Opus 5.5 at 09:00 Eastern and Sonnet 5.5
hourly from 10:00 through 15:00, with shorter research instructions.

Legacy retirement is verified: 172 local source files and 59 main plus 15
shadow Oracle source files were archived; old units were masked and legacy
directories protected. Existing protective broker orders were left untouched.

Cloudflare hosts the active app. New freshness proofs, compact market data,
research receipts and every-minute watchdogs are deployed in Worker version
`62b0a13e-02ee-44ff-8555-607e94e3d37f`, with migrations 0010/0011 applied.
All 388 unit tests, the full native runtime suite and hosted asset/auth/private
file/MCP checks passed. At 2026-11-17T01:11:37.069Z, primary health and current
primary/backup heartbeats were verified. Oracle is installed under a separate
restricted user; its timer is enabled/active and its last check succeeded.
That user cannot read the old broker environment and has no order capability.
Oracle's direct generic push test returned one provider acceptance and no
failures, and the user explicitly confirmed that alert arrived on the phone.
No outage was forced. Claude's connector settings show all nine tools set to
Always allow. A fresh Sonnet 5.5 Manual diagnostic completed policy, run start,
compact SPY data, context and completion; its market-closed receipt was
independently verified at 2026-11-17T01:16:19.578Z. One repeated context
permission prompt was explicitly reconfirmed. No report, proposal or order
was created. The connector cannot approve/execute trades; the first future
timed run remains unverified, separately from this manual diagnostic.
The hosted after-hours market-data check correctly labeled its quote stale;
tool operation does not establish a fresh executable quote or a real fill.

The 20% daily gross-turnover and 2% per-order limits remain; buying and selling
both consume turnover, so a full portfolio transition may require multiple
sessions. No real order was used as a verification test.

See [current setup](cloud-review/MORNING-SETUP.md),
[integration evidence](cloud-review/INTEGRATION-CHECK.md), and
[cutover/watchdog work](docs/superpowers/plans/2026-11-16-cloud-cutover-watchdogs.md).
No simulated order, backtest or model output establishes profitable live trading.

## Getting started

See **[SETUP.md](SETUP.md)** for a step-by-step guide: Cloudflare D1, secrets,
deploying, enrolling a phone passkey, and connecting Claude's scheduled tasks.
Start on Alpaca paper trading; live execution stays disabled until you turn it
on deliberately.

## How it works

Claude runs on a schedule, researches public sources, and may draft a proposal
card. A push notification reaches your phone. **You** approve with a passkey,
and only then does the Worker re-check the live quote, cash and risk limits and
submit a single exact order to Alpaca. Claude holds no execution capability:
every tool it has returns `canExecute: false`, and it can never approve,
submit, cancel or modify an order.

This is not financial advice and nothing here predicts returns.
