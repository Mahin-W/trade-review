# Cloud cutover, fresh context and operational alerts

User authorized implementation, legacy cleanup and a Claude-only decision path.
Cloudflare remains primary; the existing Oracle host is the independent alerting
backup, with notification credentials only. Explicit owner trade approval,
no borrowing, no shorts and current risk/turnover ceilings remain enforced.

## Verified checkpoint

- Owner cash-only activation and separate Claude trade-draft opt-in are recorded
  in D1. At 2026-11-17 00:59 UTC, a real Claude UI context call returned enabled
  trading, `canExecute: false` and 29 positions. These owner setup actions are
  complete; the connector has no execution authority.
- Legacy retirement completed: 172 local source files archived; 59 main and 15
  shadow Oracle source files archived; old units masked and legacy directories
  protected. No orders were canceled. Read-only inspection found all 29 current
  holdings inside the existing asset universe and two protective orders intact.
- All seven Claude task models and shortened prompts were saved: 09:00 Opus 5.5,
  10:00–15:00 Sonnet 5.5. The 15:00 task was reopened to verify its saved model.
  Morning guidance permits six searches/eight opens and under 400 report words;
  hourly guidance permits two searches/three opens, one compact data call and
  at most one unapproved card. These instructions reduce intended usage but do
  not establish provider-enforced token caps.
- Verification passed: 388/388 unit tests, the complete native runtime suite,
  the standalone native watchdog test, and compact-data tests/runtime fixture.
  All external runtime traffic was intercepted; simulated broker writes/fills
  are not real executions. No real order was submitted as a test.
- **Worker deployment and hosted verification complete:** migrations
  0010/0011 are applied and the combined Worker version is
  `62b0a13e-02ee-44ff-8555-607e94e3d37f`. Hosted asset/auth/private-file checks
  and both MCP client generations passed, exposing nine tools with no approval
  or execution tool. At 2026-11-17T01:11:37.069Z, health was true with no incidents,
  primary cron at 01:11:00.103Z and backup heartbeat at 01:10:48.269Z.
- Oracle installation succeeded under a separate user with Node 22.23.5; its
  timer is enabled/active, the one-shot service succeeded (exit 0) and its
  health result was OK. The monitor UID cannot read the legacy broker
  environment. Both old writer services remain masked with MainPID=0.
- Live read-only context reported enabled trading, `canExecute:false`, 29
  positions and a context proof. Compact data returned IEX coverage, an
  available calendar and 60 completed bars without raw arrays. The market was
  closed and the quote was labeled stale. No real order was submitted.
- Oracle's direct generic push test returned accepted=1, failed=0 and removed=0;
  the transport correctly did not claim device delivery. The user subsequently
  explicitly confirmed the Oracle alert arrived, recorded as
  `backupNotification.userConfirmedPhoneReceipt=true`. No outage was forced.
- Claude's connector settings show all nine named permissions checked as
  Always allow. The old chat retained a cached six-tool catalog; a fresh
  Sonnet 5.5 Manual diagnostic successfully called policy/start/compact SPY
  data/context/completion, with one repeated context permission explicitly
  reconfirmed as Always allow. These tools have no approval/execution capability.
- Independent verification at 2026-11-17T01:16:19.578Z found run
  `research-20261117T01` COMPLETED / market_closed, started 01:14:50.493Z and
  finished 01:15:29.105Z with no report ID. Health was true and cron was current
  at 01:15:59.962Z. No report, proposal or order was created by the diagnostic.
- **Remaining evidence boundary:** the confirmed notification is one direct
  delivery test, not a full outage/recovery drill or a future-delivery guarantee.
  The successful manual connector/read-receipt diagnostic is not a scheduled research run; the
  first revised scheduled run remains unverified until it actually occurs.

## Design and evidence boundaries

- Retire launch/install/deploy paths for old strategies; archive source and
  historical results reversibly. Preserve secrets in their existing protected
  locations, current research skills, the active Cloudflare app and broker-held
  protective orders. Mask old Oracle units and retire direct launch paths.
- Give Claude server-timestamped quantitative context from existing Alpaca data
  access. Label IEX venue coverage, completed-bar dates and any delayed or missing
  data. No quantitative strategy may independently choose or submit an order.
- Mint account/policy/symbol-bound context receipts after fresh broker reads.
  Bind immutable evidence to pending intent hashes; retain original timestamps
  on retries. Recheck a trusted freshness deadline synchronously immediately
  before POST. Human-created tickets obtain their evidence server-side. The
  creation window is two minutes; context validity is 15 minutes from capture,
  with the earlier context/ticket expiry governing review. Final execution
  observations must satisfy the 10-second freshness bound.
- Research sources and publication times are claims unless independently
  retrieved. Reject future dates and label historical evidence; do not claim
  that fresh market context proves every narrative assertion is current.
- Persist started/completed/failed/no-change research runs. One-minute Worker
  cron records its own checks, bounded broker probes, reconciliation state and
  notification results. Track original incident age, deduplicate notifications,
  and alert on both failure and recovery. Monitoring never retries an order.
- Expose private operational status in the phone app. An independent Oracle
  monitor checks Cloudflare liveness/health and sends direct push if the primary
  fails. It cannot trade and must not inherit legacy brokerage credentials.
- Update all seven Claude prompts for fresh context, quantitative data, explicit
  run receipts and a review of every existing holding for tomorrow's transition.
  Recommendations still require owner approval; current pacing may spread a
  full portfolio transition over multiple sessions. Gross turnover remains 20%
  per day, released gradually, with a 2% order slice; both sales and purchases
  consume it. Existing protective stops are not automatically canceled.

## Work and ownership

1. Root: legacy retirement, Worker/phone health integration, external monitor
   deployment, Claude connector refresh and schedule prompts, final verification.
2. Freshness worker: immutable context evidence, intent compatibility, final
   synchronous freshness deadline, strict source date handling and regressions.
3. Watchdog worker: durable run receipts, operational observations/incidents,
   safe alerting contracts and regression tests; no execution authority.
4. Market-data worker: bounded read-only quote/history/benchmark module, clear
   age/coverage labels, deterministic metrics and failure/edge-case tests.

Verification uses targeted red/green tests, the full suite, native workerd/D1
with broker writes intercepted, hosted auth/asset/MCP checks, actual read-only
data calls, controlled operational-alert tests, and Claude-side tool discovery.
No real investment is submitted as a test. No claim of zero outages, guaranteed
notification delivery, profitability, or finding every possible defect is made.
