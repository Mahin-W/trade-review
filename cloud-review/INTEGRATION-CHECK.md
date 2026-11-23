# Integration check — November 16, 2026

This record separates observed live state, isolated tests and rollout work. It does not establish that every defect has been found or guarantee performance, availability or phone delivery.

## Latest release: 30-minute live reviews

Worker `1ac5ec53-a5b9-47b5-9384-0479e4549018` is deployed with `0012_thirty_minute_review.sql` applied. New live context proofs and tickets have 30-minute lifetimes; the earlier exact saved deadline controls. Existing 15-minute cards and receipt replays retain their original immutable deadlines. The migration copies proof rows unchanged and restores the same index/immutability safeguards. Paper/synthetic timing is unchanged.

All 413 unit tests passed, including 30-minute approval/expiry boundaries, legacy 15-minute behavior, migration preservation, immutable retries, exact-duration rejection, and the unchanged 10-second final snapshot deadline. The native workerd/D1 suite and hosted asset/auth/legacy+modern MCP checks passed. All seven Claude prompts were saved and verified with 30-minute new-card guidance, without triggering additional research runs.

At **2026-11-17T01:46:10.014Z**, the live connector issued portfolio-only context at **2026-11-17T01:46:09.552Z**, expiring **2026-11-17T02:16:09.552Z**: exactly 1800 seconds, with the unchanged 120-second creation window. Primary health was true; cron `2026-11-17T01:45:55.957Z` and backup `2026-11-17T01:45:09.720Z` were current. No proposal or order was created. The earlier rollout checks below retain their original observation times.

## Confirmed live state

- At **2026-11-17T00:33:55.983Z / November 16, 19:33 Eastern**, the real account configuration was verified as 1× maximum buying power and no short selling.
- At **2026-11-17 00:59 UTC / November 16, 19:59 Eastern**, owner activation and the separate Claude trade-draft opt-in were verified in D1. A real Claude UI `get_trade_context` call returned enabled trading, `canExecute: false` and 29 positions. Activation and opt-in are complete; no repeat phone setup is required.
- The enrolled owner passkey and Home Screen app remain in use. The user previously confirmed receipt of a Cloudflare-sent test push. That does not confirm delivery of every research or operational alert.
- A read-only transition check found 29 current holdings, all in the verified trading universe, and two existing protective orders. No orders were placed or canceled as an implementation/verification test. The protective orders remain broker-managed.
- Legacy writers are retired: 172 local source files archived; 59 main and 15 shadow source files archived on Oracle; old units masked and legacy directories protected. Archived source is retained for recovery, not as an active strategy.

## Confirmed fixes

The observed activation rejection was HTTP 422, code `40010001`: Alpaca rejected an options-level update on this options-disabled account. The adapter reads fresh configuration, always requests 1×/no-shorting, and includes an options downgrade only if the current reported options level is positive. It does not accept arbitrary settings or retry an uncertain PATCH.

Fractional permission, suspended-trading and closing-only flags are validated. An explicit fractional prohibition blocks fractional orders. Suspension blocks orders; closing-only allows only otherwise-eligible covered sells. The account is still not converted to a cash account, and reported cash/capacity does not prove settlement.

Activation diagnostics expose finite safe stages/codes rather than private broker text. Offline/failed UI refreshes disable live actions and mark saved state stale. Notification taps only open review. Native push redirects are blocked without forwarding credentials; VAPID authorization reuse is durable and tested.

## Freshness and monitoring additions

**Earlier combined Worker deployment and hosted checks:** `a3e247d6-9358-49db-ad00-32402a97bb14`; migrations 0010 and 0011 are applied. The safe live verification receipt is timestamped **2026-11-17T01:32:04.923Z**. The user explicitly confirmed physical-phone receipt of the independent Oracle test alert; no outage was forced.

- Context proofs are bound to account, policy and symbols. Proposal creation has a two-minute window from capture. For new live cards, proof validity ends 30 minutes after capture; ticket review also expires after 30 minutes, and the earlier bound applies. Older cards keep their saved deadlines. Replays do not refresh evidence. Final fresh broker/quote checks use the 10-second execution bound immediately before the only possible submission call.
- Compact IEX market observations and completed-session/SPY comparisons expose gaps and timestamps. Raw bars require an explicit request. Optional provider news excludes the latest 15 minutes and may be delayed longer. Historical returns and model claims are not predictions or independently verified facts.
- Explicit started/completed/failed/no-change research receipts survive retries without refreshing their times. A report-created outcome must reference the real matching stored report.
- Every-minute Cloudflare checks cover broker readiness, in-session quote age, reconciliation, scheduled research, cron and backup heartbeats, and push outcomes. Official calendars determine holidays/early closes; monitoring does not invent missed runs before its installation time.
- UNKNOWN-order age is independent of changing journal timestamps. Empty reconciliation cannot fabricate resolution. Inactive accounts, failed observations and failed/no-subscriber pushes cannot appear healthy. Closed-market quote checks are labeled `MARKET_CLOSED` rather than fresh quotes.
- Alerts have durable incident identities, leases, bounded retry timing and recovery transitions. Acceptance by a push provider is never marked as device delivery.
- The independent Oracle monitor has a dedicated restricted token and push material, not broker credentials or order capabilities. Installation succeeded under a separate unprivileged user with Node 22.23.5. Its timer is enabled/active, the one-shot service returned Result=success and ExecMainStatus=0, and its own health result was healthy=true/code=OK. The monitor user was verified unable to read the old broker environment; both old writer services remain masked with MainPID=0. The user explicitly confirmed the direct generic Oracle test alert arrived on the physical phone; no outage was forced.

The 20% gradually released daily gross-turnover limit and 2% order slice remain. New buys have 80% gross, 5% name and 25% sector ceilings; covered sells can reduce excess exposure. Both sides count toward turnover. Protected symbols remain blocked by their existing broker orders. Transitioning the entire portfolio may take multiple sessions.

## Claude schedule and usage controls

All seven schedules were saved in the Claude UI: **09:00 Opus 5.5** and **10:00–15:00 Sonnet 5.5**, weekdays in America/New_York. The 15:00 task was reopened and still showed Sonnet. Shortened prompt text is preserved in [morning instructions](integrations/claude-morning-instructions.txt) and [intraday instructions](integrations/claude-intraday-instructions.txt).

Morning guidance allows at most six searches, eight source opens and a report under 400 words. Hourly guidance allows two searches, three source opens, one compact market-data call and up to three distinct ranked unapproved candidates; quiet runs use no report/card and at most 60 reply words, while material reports stay under 200 words. These are saved task instructions, not provider-enforced token caps. Account usage and scheduling delays can still vary. No paid API model or paid data plan was added.

The November 17 morning prompt asks for one private review of each current holding and a staged transition outline. It does not authorize liquidation, protective-order cancellation or autonomous execution.

## Test evidence and rollout gate

- **401/401 unit tests passed.**
- **Full `npm run test:runtime` passed**, including packaged workerd, isolated D1, cryptographic passkeys, native push, live-flow replay/reconciliation and MCP clients.
- **`node tests/watchdog-runtime.mjs` passed** against native workerd/D1: scheduled orchestration, fixed-origin broker GETs, no-change receipt replay, holiday cache, unknown-order age and generic failure/recovery alerts.
- Compact market-data verification included 17 focused tests and an isolated native runtime pass.

All runtime outbound requests were intercepted. Broker settings writes, order acceptance, partial fills and fills in those checks were synthetic. These tests used no real order and do not demonstrate profitability or actual phone delivery. Separate live checks above were read-only except the explicitly authorized account-settings/owner opt-in actions.

Migrations **0010_watchdog.sql** and **0011_context_proofs.sql** are applied, and the combined Worker deployment is version **`a3e247d6-9358-49db-ad00-32402a97bb14`**. Hosted asset hashes, authentication/private-file rejection and both legacy/modern MCP client checks passed. Both MCP generations discovered nine tools, with no approval or execution tool.

At **2026-11-17T01:32:04.923Z**, the primary reported healthy with no incidents, last cron **01:31:57.017Z** and backup heartbeat **01:31:56.959Z**. Broker, calendar and reconciliation checks were OK; quotes were explicitly `MARKET_CLOSED`. A live read-only context response remained enabled with `canExecute:false`, 29 positions and a context proof. Compact market data reported Alpaca/IEX, an available calendar, 60 completed bars summarized without raw arrays and a stale quote during the closed market. This is evidence of correct labeling and tool operation, not a fresh executable quote or a fill.

No real orders were submitted. Claude’s connector settings displayed all nine tools, each named permission checked as **Always allow**. The old chat retained a cached six-tool catalog; a fresh **Sonnet 5.5 Manual** diagnostic used the current connector and successfully completed all five requested calls: policy, start, compact SPY data, account context and completion. One account-context permission prompt appeared despite the settings and was explicitly set to Always allow under the user’s authorization. These settings do not authorize approval or execution: those capabilities are absent from the connector. Independent verification at **2026-11-17T01:16:19.578Z** found `research-20261117T01` **COMPLETED / market_closed**, started **01:14:50.493Z** and finished **01:15:29.105Z**, with `reportId:null`. Health was true and the cron heartbeat was **01:15:59.962Z**. No report, proposal or order was created. This was an actual manual diagnostic, not a full research exercise or scheduled execution; the first future timed run with the revised prompts remains unverified until it occurs.

The prior ordinary push test was confirmed by the user. The new Oracle direct generic notification test returned **accepted=1, failed=0, removed=0**; its transport response correctly did not claim device delivery. The user then explicitly confirmed **YES, the Oracle alert arrived**, and the verification record has `backupNotification.userConfirmedPhoneReceipt=true`. This confirms provider acceptance and actual phone receipt for that independent test. No health outage was forced, so it is not a full outage/recovery drill or a guarantee for later alerts.

## Multiple-candidate and notification-gap update

All seven Claude prompts were saved and their resulting text verified in the UI. They now allow zero to three distinct, ranked unapproved candidates per run, within the existing one-call hourly quantitative-data budget (up to three symbols), search budgets and schedule. Each candidate needs separate exact phone approval; combined hypothetical buys cannot reuse cash or assume sell proceeds. Multiple cards from one context share its saved expiry (30 minutes for new cards) and are review options, not promised fills. There is no server one-order-per-hour cap; an isolated regression now proves two independently approved orders can submit 11 minutes apart in one hour after terminal reconciliation with new context and permitted budgets. Live risk limits were unchanged.

Trade-tool internal server failures now reach the existing operational hooks. Partial quote/history/news/calendar provider failures also create observations; recovery matches the failed operation and symbol coverage. Normal closed-session stale quotes, empty news and short IPO history do not masquerade as provider failures. Primary and backup health pushes include only an allowlisted component label, with no account figures, ticker or raw error in the notification. Oracle's updated bundle SHA256 is `43ba2647c794b182ad6ede745aa71908db4dad8fd0066554029a57d6bbc0cfc1`; the enabled/active timer and Result=success/ExecMainStatus=0 were verified after installation.

The updated release passed 401 unit tests, the full native runtime suite, dedicated native watchdog and market-data checks, exact hosted asset/auth checks and both hosted MCP generations. At **2026-11-17T01:32:32.055Z**, production health remained true; new trade-context and market-data observations were independently confirmed in persistent health status after read-only connector calls. No real orders, new device-delivery test or forced production outage was used. Existing confirmed phone tests remain the delivery evidence. Simultaneous monitoring/push-provider outages and offline devices remain limits; no absolute availability or delivery guarantee is claimed.
