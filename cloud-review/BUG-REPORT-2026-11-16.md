# Trade Review: readiness and possible-bug report

Audit date: November 16, 2026 Eastern / November 17 UTC. Scope: Claude schedules and permissions, research and market data, Cloudflare Worker/D1, phone authentication and notifications, Alpaca execution, Oracle monitoring, and recovery. This is a read-only audit. Findings below were **not repaired** during this audit. No real orders, live test pushes, outages, permission changes, or deployments were initiated.

## Readiness verdict

**Not fully ready for the promised unattended workflow.** The deployed infrastructure was healthy when checked, but Claude's **Create trade proposal** tool currently requires approval again. The scheduled tasks use Manual permissions, so a run reaching that tool can pause before creating a phone review card. The other eight tools remain Always allow. Claude explains that this tool changed after permission was granted. The earlier all-tools-allowed verification is therefore stale.

The 9 AM research brief is configured, and phone delivery has worked in earlier user-confirmed tests from both Cloudflare and Oracle. That does not establish tomorrow's scheduled research → draft → phone → approval → broker-fill workflow. Only a manual, after-hours research diagnostic is recorded so far. There are also material notification and recovery gaps described below.

### What is configured for Tuesday, November 17

| Time, Eastern | Intended behavior | What is actually established |
|---|---|---|
| 9:00 AM | Opus starts the premarket brief; target completion by 9:25 | Task active and next run verified in Claude UI. Completion time is a target, not a guarantee. |
| Before 9:30 AM | Brief with market conditions, risks and zero to three watchlist ideas; review existing holdings | No premarket trade cards. A useful idea or trade is not guaranteed. |
| 9:30 AM | Regular market opens | Alpaca's calendar reports 9:30–16:00 for November 17. |
| 9:45 AM | App's ordinary execution window begins | There is no separate 9:45 scheduled research task. |
| 10 AM–3 PM, hourly | Sonnet reviews developments; can create up to three distinct pending candidates | Draft permission currently needs reapproval. Hourly review is not continuous event monitoring. |
| After a new card | Push notification; owner opens private app and explicitly approves or rejects | New cards expire at the earlier saved ticket/context deadline, up to 30 minutes from context; existing 15-minute records retain their saved deadline. Notification delivery has gaps; execution repeats fresh broker/quote/risk checks. |
| After approval | Attempt exact reviewed DAY limit order if all checks pass | No guaranteed fill. Only one active discretionary order at once; execution validation requires at least 11 minutes since the prior counted approval. It does not queue and wait for that interval. |
| Every minute | Cloudflare checks/reconciles; Oracle independently monitors primary health | Current timers/heartbeats verified. Oracle alerts after its failure threshold. Neither path guarantees device delivery. |

The first scheduled **trade-card-capable** run is 10 AM, not market open. Three cards are choices, not three promised orders. Cards from one context share an expiry. Existing protective orders, cash, exposure, pacing and an unresolved earlier order can prevent later approvals. The ordinary submission window ends 30 minutes before the regular close.

### Verified live snapshot

- Worker version `1ac5ec53-a5b9-47b5-9384-0479e4549018` serves 100% of traffic; deployed at `2026-11-17T01:45:54Z`. Migration 0012 is applied.
- At `01:55:30Z` (8:55 PM Eastern), primary health was healthy with no incidents; cron and backup heartbeat were current. This health bit does **not** test every readiness dependency.
- Alpaca account was ACTIVE, blocking flags false, cash/non-margin capacity nonnegative, short market value zero, maximum margin multiplier 1 and no-shorting enabled. Two existing GTC sell trailing stops were open. No orders were changed.
- Oracle timer was enabled/active with a successful last result. Old `claudetrader` and `alpaca-quant-shadow` services were masked/inactive, with no main process. The installed monitor bundle hash matched the expected bundle. Disk had about 35 GB free; about 583 MB RAM was available at the snapshot.
- At `01:59:24Z`, Claude showed eight Always allow tools and **Create trade proposal: Needs approval**.
- Seven Claude tasks were active with the intended Eastern times and current three-candidate/30-minute instructions. Usage UI showed 2% session and 34% weekly usage: no immediate exhaustion was observed. Shared future usage remains a dependency.
- The latest recorded push had one provider acceptance and no failures. Provider acceptance was explicitly recorded as **delivery unconfirmed**. Earlier physical phone confirmations apply to those specific tests only.

Evidence files: [live readiness](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-live-readiness.json), [runtime and credential checks](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-runtime-security.json), [Claude permissions](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-claude-permissions.json), [permission screenshot](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-claude-trade-permission.png), [schedules](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-claude-schedules.json).

## How to read the findings

**P1:** current blocker/security exposure, or high-impact failure under an explicitly stated condition. **P2:** meaningful correctness, availability or missing-workflow issue. **P3:** smaller rejection, diagnostics or coverage issue. Priority is repair priority, not evidence that money has already been lost.

**Current** means directly observed in this deployment. **Reproduced** means demonstrated against the unchanged code with synthetic state. **Source-confirmed** means the behavior is present in code. **Gap/risk** means missing implementation or evidence, not a demonstrated production incident. A conditional finding is not a claim its trigger is currently present. This audit cannot enumerate every possible bug or establish future profitability.

## Immediate blockers and security exposure

### A01 — P1, current: Claude's draft permission reset

The current Claude permissions page says the tool changed since Always allow was selected. All seven scheduled tasks use Manual permission mode. A scheduled task can perform allowed research, then pause at `create_trade_proposal`, producing no review card or card notification. No run was forced to manufacture this failure. Source definition: [trade-mcp.mjs](/Users/mahin/alpaca-claude-trader/cloud-review/src/trade-mcp.mjs:104). The saved all-nine-allowed assertion in [claude-schedule.json](/Users/mahin/alpaca-claude-trader/cloud-review/integrations/claude-schedule.json:4) no longer matches the UI.

**Repair:** restore the previously authorized draft-tool permission and make post-schema-change permission verification a deployment gate. Then verify a real timed run within the allowed research/draft scope. This permission would allow drafts; it must never grant order approval. The setting was left unchanged in this report-only audit.

### A02 — P1, current: retired Oracle host retains working live broker keys

`/home/ubuntu/alpaca-claude-trader/.env` still exists on Oracle with mode 0600. Its saved Alpaca credentials successfully authenticated one read-only GET of account status during this audit. The dedicated monitor user **cannot** read that file, and the old bot services are stopped. However, compromise of the old Ubuntu owner or root could still expose trading-capable credentials. There is no evidence here of compromise or unauthorized trading.

**Repair:** inventory the remaining copies, remove broker credentials from the monitor-only host, and rotate the old credential pair with a coordinated Worker-secret update and read-only account verification. Simply stopping a service does not revoke its keys. Do not rotate blindly and break the only active broker connection.

## Research, Claude and market data

Detailed reproductions and locations: [research audit](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-research-2026-11-16.md).

| ID / priority / evidence | Trigger and consequence | Repair |
|---|---|---|
| **R1 · P2 · reproduced** — Timestamp mismatch | Provider news can supply `2026-11-17T13:00:00Z`; the phone form also accepts timezone offsets. Trade creation requires canonical UTC milliseconds. Equivalent dates fail with 400 unless normalized. | Normalize valid RFC3339 before hashing/submission and test the actual data→MCP and phone→API boundary. |
| **R2 · P2 · reproduced** — Hourly run identity collision | A delayed 9 AM task starting at 10:02 shares the 10 AM task's current-hour key. Two workers can duplicate research, conflict on content or leave a saved report paired with an earlier no-change outcome. | Bind intended schedule slot/task and bounded attempt ownership; make already-complete runs stop rather than repeat work. |
| **R3 · P2 · reproduced** — Report capacity contradicts retention | Allowed cadence is seven weekday reports; retention is 90 days but capacity is 256. A weekday-only fixture reached the 257th report and failed 429 on day 50, with nothing old enough to prune. | Size or archive storage for the permitted cadence and alert before capacity. This is not a claim that the current database is full. |
| **R4 · P2 · reproduced** — Saved item can lose its notification | Report/card save succeeds, then push fails or the process dies. Identical retry finds the saved receipt and skips the notification hook. There is no durable item-notification outbox. | Atomically record pending notification work with the item; retry independently with stable IDs and per-device outcomes. Never repeat a trade to repair a push. |
| **R5 · P2 · reproduced** — Completion can be asserted without research | `no_material_change` can satisfy research health without a research-evidence receipt. `market_closed` is not independently calendar-validated. An old STARTED receipt can complete much later. | Validate the scheduled slot/calendar and bounded observation coverage; distinguish incomplete from no-change and late from on-time. A receipt still cannot prove a qualitative thesis true. |
| **R6 · P2 · source-confirmed gap** — Drafting lacks current constraints | Claude gets cash/holdings/static limits but not released/spent turnover, next approval time, open/protective blockers, non-margin cash buffer or exact policy sector map. Plausible cards may fail when approved. | Return a server-calculated indicative budget/blocker summary; recheck at approval and never silently resize. |
| **R7 · P2 · trust/privacy risk** — Fresh account proof is not verified research | HTTPS source syntax and model-supplied dates do not prove source claims. A 23-hour-as-of report with a 26-year-old source saved in a fixture. Private holdings and web-search capability coexist in one model session; prompt instructions are the main isolation control. | Separate public research from minimal private drafting context, track actual retrieval/claim coverage, and expose unknown/old evidence. No leakage or successful prompt-injection exploit was demonstrated. |
| **R8 · P2 · operational risk** — Claude usage budget is prompt-only | Search/word limits are instructions, not hard token limits. Large pages, retries, other account use or quota/model changes can halt scheduled work. Current usage was not exhausted. | Measure timed-run usage, bound tool work per run and explicitly record quota-limited/incomplete outcomes. Do not silently buy credits. |
| **R9 · P3 · guidance/baseline gap** — Conflicting skill instructions and weak continuity | The research skill forbids account/order tools while the task separately authorizes private drafting. Separate sessions lack a deterministic previous-report coverage tool for “since last hour.” | Scope the skill to public research, clarify task precedence and provide a compact prior coverage baseline. A real model failure from this conflict was not tested. |

Key references: [publication validation](/Users/mahin/alpaca-claude-trader/cloud-review/src/trade-intents.mjs:56), [news timestamps](/Users/mahin/alpaca-claude-trader/cloud-review/src/market-data.mjs:162), [report capacity/run identity](/Users/mahin/alpaca-claude-trader/cloud-review/src/research-store.mjs:9), [run completion](/Users/mahin/alpaca-claude-trader/cloud-review/src/research-runs.mjs:27), [report notification hook](/Users/mahin/alpaca-claude-trader/cloud-review/src/research-mcp.mjs:133).

IEX is a limited exchange feed, not consolidated market-wide quotes/volume. The configured news path excludes the latest 15 minutes, and completed daily bars omit the current New York date. These limits are deliberately surfaced; they do not provide constant or comprehensive market awareness. A 60-second research freshness label is separate from the tighter 10-second execution check. [Alpaca market-data documentation](https://docs.alpaca.markets/us/v1.1/docs/about-market-data-api). Claude usage depends on model, context and tools; separate scheduled sessions do not create a verified shared research ledger. [Claude usage guidance](https://support.claude.com/en/articles/9797557-usage-limit-best-practices), [scheduled tasks](https://support.claude.com/en/articles/13854387-schedule-recurring-tasks-in-claude-cowork).

## Alpaca, risk accounting and order recovery

Detailed evidence and provider documentation: [broker audit](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-broker-2026-11-16.md).

| ID / priority / evidence | Trigger and consequence | Repair |
|---|---|---|
| **B1 · P2 · reproduced** — Turnover uses reviewed price, not actual proceeds | A sell fills favorably above its limit. Fixture: $200 reviewed sell realizes $202; a later $65 buy passes. Recorded gross is $265, actual $267, released allowance $266.67. The better sale is beneficial, but the stated gross-dollar control is inaccurate. | Persist actual execution notional and conservative unresolved reservations. Explicitly define reviewed-size versus realized-dollar slice policy. |
| **B2 · P3 · reproduced** — Sub-$1 buy reaches broker | A $0.50 fractional buy passes app preflight and reaches the fake submit method, despite Alpaca's buy-entry minimum. | Validate minimum buy notional with exact arithmetic before card storage and transport; preserve legitimate residual liquidation. |
| **B3 · P2 · source/probe-confirmed gap** — Terminal fills never reconsidered | Once FILLED, reconciliation performs no more lookups; a subsequent correction/bust cannot update the journal. The fixture proves exclusion, not a real bust's exact status transition. | Separate immutable execution/correction events from ordinary monotonic order status; reconcile recent activities and surface discrepancies. Verify direct Trading API event availability before implementation. |
| **B4 · P2 · reproduced recovery gap** — Crash before POST can lock trading indefinitely | After a durable claim but before POST, a crash leaves ambiguity. Repeated 404 lookups over three synthetic hours retain UNKNOWN and block every new discretionary order. No automatic repost is attempted, correctly. | Add an authenticated, audited manual resolution procedure with broker-history evidence and proof the original attempt cannot still submit. A 404 alone must not unlock/retry it. |
| **B5 · P2 · historical safety-feature gap** — No automatic new-position protection | Existing native stops are preserved. New buys do not automatically get stops; fractional software exits, exposure trims and debit repair are not implemented. A historical spec requested separate standing protection; the current approved-flow documentation does not promise it. | Explicitly document current coverage and decide any separately authorized standing policy. Do not restart old strategy writers or invent permission for unattended sales. |
| **B6 · P2 · unresolved operating decision** — Stale monitoring does not gate execution | Fresh human-approved orders can pass while monitoring has no heartbeat; the fixture submits with zero health observations. Quotes/risk/approval checks still run. Historical spec requested a heartbeat gate; later plan describes alerts. | Choose advisory monitoring or a narrowly scoped reconciliation-liveness gate with recovery semantics. Do not freeze trading merely because an unrelated notification/research service fails. |

References: [turnover calculation](/Users/mahin/alpaca-claude-trader/cloud-review/src/live-trading.mjs:104), [risk limits](/Users/mahin/alpaca-claude-trader/cloud-review/src/live-risk.mjs:89), [execution/recovery](/Users/mahin/alpaca-claude-trader/cloud-review/src/live-execution.mjs:125), [active-only reconciliation](/Users/mahin/alpaca-claude-trader/cloud-review/src/trade-intents.mjs:363), [historical protection/heartbeat requirements](/Users/mahin/alpaca-claude-trader/docs/superpowers/specs/2026-11-15-opus-cloud-trader-design.md:246). Alpaca documents sell-limit price improvement and its minimum buy entry. [Order behavior](https://docs.alpaca.markets/us/docs/orders-at-alpaca), [minimum entry](https://alpaca.markets/support/can-we-submit-orders-smaller-than-1-usd-in-notional-value).

Additional operating boundaries:

- The turnover ledger charges this app's claimed non-rejected orders, often conservatively at full reviewed size after cancellation/partial fill. It does not import manual trades, native-stop executions or historical writers. An **account-wide** daily gross-turnover guarantee is not established.
- Two existing native stops block further app orders on their symbols. There is no cancel/replace UI. Ordinary risk-reducing sells also obey the size, pacing and session limits; an immediate full portfolio transition is not promised.
- A model-generated pending card reserves no cash and is not a guaranteed executable order. Approval while another order remains active is not a hidden queue; an unsubmitted approved card may need replacement with genuinely fresh analysis and a new decision.
- “Cash-only” here enforces 1×/no shorts and conservative available cash/capacity. It does **not** convert the brokerage account into a cash account or establish a complete settled-funds ledger. A stricter settled-cash-only requirement needs activity/settlement reconciliation.
- Stopping old services is not a broker-enforced single-writer lock. Manual broker activity or another key holder can race the last snapshot. Broker restrictions remain authoritative.

**Current PDT check:** older $25,000/day-trade-count assumptions should not be used as current Alpaca blockers. FINRA's replacement framework took effect June 4, 2026 with a transition window for firms; Alpaca says it implemented the replacement in production and removed its old PDT restrictions. Its intraday-margin and house constraints still apply. This audit does not certify every account-level restriction. [FINRA Notice 26-10](https://www.finra.org/rules-guidance/notices/26-10), [Alpaca implementation notice](https://alpaca.markets/blog/finra-retires-the-pdt-rule-introducing-alpacas-new-intraday-margin-framework/).

## Cloudflare, monitoring and push delivery

Detailed query counts, race reproductions and source locations: [operations audit](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-ops-2026-11-16.md).

| ID / priority / evidence | Trigger and consequence | Repair |
|---|---|---|
| **OPS-01 · P1 conditional · reproduced** — Outage alerts exceed Free D1 invocation budget | With one synthetic device/cold auth cache, 0/1/2/3/5 incidents used 26/36/44/52/68 D1 calls. An enforced limit of 50 breaks three-incident completion; at five, push acceptance can occur before its record fails and another alert is skipped. Actual billing tier remains unverified. | Batch suitable statements, budget each invocation and bound dispatch work. Test real push preparation plus reconciliation under the free quota; a paid upgrade is not the required fix. |
| **OPS-02 · P2 · reproduced** — Concurrent recovery can leave false red incident | Older failure writes observation, newer success completes, then older failure inserts an unresolved incident. The observation is OK while the incident is still red. | Atomically/version-condition observation and incident updates. |
| **OPS-03 · P2 · reproduced** — Resolved incidents consume new-alert capacity | 256 resolved/notified incidents younger than 30 days prevent insertion of a new specific incident. Failed observation remains, so health is red, but the specific alert is missing. | Evict/archive resolved history before refusing a new active incident; retain an overflow alert. |
| **OPS-04 · P2 · reproduced** — One successful device suppresses another's retry | With accepted=1/failed=1, an incident generation is marked notified. The failed iPhone may never receive it even after its provider recovers. Both primary/backup aggregate outcomes. | Track transient delivery failures per subscription and incident generation. |
| **OPS-05 · P2 · source-confirmed** — Push expires after 60 seconds | All alert classes use TTL 60. A phone offline for over a minute can miss a provider-accepted message while its card remains reviewable until the earlier saved ticket/context deadline, up to 30 minutes from new context. Accepted generations are not resent. | Choose relevance-based TTL, bounded by card expiry; use stable tags and reconcile inbox state on open. No TTL guarantees delivery. |
| **OPS-06 · P2 · reproduced** — Old symbol failure can stay red forever | A failed AAPL request gets no matching future call; healthy SPY checks or market close do not resolve it. General health can remain red after the relevant condition ends. | Distinguish session staleness from provider failure, re-probe exact subjects within budget, and represent old evidence as unverified. |
| **OPS-07 · P2 · reproduced configuration gap** — Backup liveness can hide unusable push configuration | Valid-format mismatched VAPID keys pass startup/liveness until an outage requires signing; then no provider request is sent. Earlier real phone confirmation shows this is not an observed current mismatch. | Cryptographically check the pair at startup; report subscription/signing readiness separately from process heartbeat. |

Cloudflare documents 50 D1 queries per Free invocation and that a batch counts once against that limit. The local counts demonstrate incompatibility under that plan, not an induced hosted outage. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/). Apple documents that TTL governs offline retention; provider acceptance is not a device receipt. [Apple Web Push](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers.md).

Primary and Oracle share the phone's push provider/subscription and VAPID identity. Oracle is a separate compute monitor, **not an independent delivery channel**. Phone/network/permission/provider failure can defeat both. If Cloudflare and Oracle both fail, neither can notify through itself. A separate channel or external dead-man check would cover more failures; guaranteed notification is impossible.

## Phone workflow and missing user controls

### U1 — P2, reproduced: an open app can display stale cards/order status

The per-second timer updates countdowns and rendered health age, but does not poll live cards or broker status. Refresh occurs on foreground/online/manual load or synthetic-test expiry. The service worker displays notifications without messaging the open page to reload.

A synthetic backend changed ACKNOWLEDGED to FILLED. Ninety timer ticks made zero network requests and the visible status remained ACKNOWLEDGED; explicit refresh showed FILLED. This is display staleness, not proof execution uses stale quotes. New cards can likewise remain absent from a continuously foregrounded page.

**Repair:** bounded foreground polling/backoff and refresh on service-worker events, with explicit last-updated time. References: [app timer](/Users/mahin/alpaca-claude-trader/cloud-review/public/app.js:835), [foreground handling](/Users/mahin/alpaca-claude-trader/cloud-review/public/app.js:1125), [service worker](/Users/mahin/alpaca-claude-trader/cloud-review/public/sw.js:31), [probe result](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-ui-probe.json).

### U2 — P2, source-confirmed missing feature: routine trade-result alerts

Notifications cover new research/cards and health incidents. There is no normal partial-fill, fill, cancellation or definitive-rejection notification pipeline. Order lookup can record status without telling the phone. An uncertainty alert/recovery is not a complete trade lifecycle feed.

**Repair:** journal each meaningful broker transition into a durable notification outbox with stable event identity. Distinguish “submitted,” “partially filled,” “filled” and “rejected.” Never announce a fill from a POST acceptance alone. References: [notification wiring](/Users/mahin/alpaca-claude-trader/cloud-review/src/worker.mjs:70), [reconciliation observations](/Users/mahin/alpaca-claude-trader/cloud-review/src/watchdog.mjs:104).

### U3 — P2, source-confirmed recovery/control gaps

The UI offers Enable Claude drafts but not Disable; the backend already accepts `enabled:false`. There is no owner UI for pausing new execution, canceling a resting order or resolving UNKNOWN. Passkey enrollment permits one credential and has no in-app add/revoke/recovery or log-out-all workflow. Loss of access to that passkey **and** any usable synced copy could lock out the desk. This does not establish that Apple account recovery is unavailable.

**Repair:** add clear revocation/pause controls and a documented broker/operator fallback; build independently authenticated credential recovery and session revocation. Do not bypass owner authentication to recover an account. Design cancel/UNKNOWN resolution separately from a blanket “retry.” References: [enable-only UI](/Users/mahin/alpaca-claude-trader/cloud-review/public/app.js:705), [draft access API](/Users/mahin/alpaca-claude-trader/cloud-review/src/worker.mjs:122), [single-owner enrollment](/Users/mahin/alpaca-claude-trader/cloud-review/src/passkeys.mjs:53), [auth routes](/Users/mahin/alpaca-claude-trader/cloud-review/src/passkeys.mjs:170).

The 24-hour app session can expire between alerts, requiring passkey sign-in. That is expected. The historical Wi-Fi secure-connection issue was not re-tested on the actual phone in this audit; previous cellular success does not prove every network works. Notifications open the app for approval; they are not permission to execute from silence or an unauthenticated lock-screen action.

## Other missing validation and operational coverage

| ID / priority | Gap and proposed verification |
|---|---|
| **G1 · P2** | **Resource headroom:** actual hosted CPU/D1 daily usage and worst-case payload/device/outage load were not profiled. Native runtime compatibility does not enforce production plan quotas. Collect real resource metrics, enforce quota fixtures and include the standalone watchdog runtime test in the normal test command. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/). |
| **G2 · P2** | **Health is narrower than readiness:** cron checks account/clock/quotes, not current 1×/no-short configuration, owner activation, Claude opt-in, changed tool permissions or actual upcoming schedule enablement. Execution may safely block while health remains green. Publish separate readiness checks and reasons. |
| **G3 · P2** | **Deploy/rollback/restore:** deploy preflight checks origin/database identifiers, not migrations. Current migration is applied, but future code-only deployment or rollback can mismatch the schema. No journal-safe restore rehearsal was demonstrated. Restoring D1 cannot undo broker activity; preserve/reconcile external client order IDs before resuming. Add schema compatibility gates and an isolated rehearsal. [Worker rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/). |
| **G4 · P3** | **Calendar cache:** first valid daily session is reused for the ET date, so exceptional intraday official calendar revisions may not update research deadlines. Current clock still controls other checks. Add bounded calendar refresh; no actual exceptional-close failure was observed. |
| **G5 · P3** | **Diagnostics/history:** stored push history omits safe provider stage/status/reason; request/quote observations lack comparable cleanup while incident/history retention is bounded. A synthetic failure beyond the 512 displayed observations, combined with failed incident insertion, produced red health with no displayed cause. A separate untruncated failure query correctly prevented false green. Return failures first and explicit truncation metadata; preserve allowlisted failure details without secrets/full push endpoints. |
| **G6 · P2** | **Real workflow acceptance:** no revised automatic timed run plus physical phone receipt plus exact human approval plus real broker fill has been observed end to end. Synthetic tests cover many mechanics but not actual venue behavior, quota, future device delivery or live recovery. Verify each real stage when authorized; never spend money merely to obtain a green test. |
| **G7 · Evidence gap** | **Investment performance:** no evidence here establishes that the Claude strategy has positive expected return or beats an index after costs/risk. No out-of-sample evaluation, attributable live performance or benchmark comparison was produced in this audit. Infrastructure health, model confidence and passing tests do not establish profitability. |

## Safeguards that held in the reviewed paths

- Claude's exposed tools can research and create unapproved drafts; no MCP approve/execute tool was found. Phone decisions bind the exact account, policy, order, evidence and deadline. Expiry is not approval.
- Atomic account-wide claim, stable client order ID and lookup-only uncertain recovery prevent ordinary duplicate POST retries. Synthetic crash/timeout probes did not produce a second order attempt.
- New cards expire at the earlier saved ticket/context deadline: up to 30 minutes from context, generally about 28–30 minutes after creation. Existing 15-minute records keep their saved deadlines and retries never extend them. Creation is constrained to two minutes from context, submission claims to 60 seconds, and execution checks require fresh account/clock/quote evidence within 10 seconds after awaited validation. Longer review time does not waive fresh execution checks.
- No reproduced borrowing, short-creation or order-mutation bypass was found. Account restrictions, available shares/cash, open-order blockers, exposure and pacing remain checked at approval.
- Old known Oracle bot services are disabled. The backup runs under a separate unprivileged user and cannot read the legacy broker environment. Monitor routes do not grant owner/order authority.
- Unknown outcomes remain blocked rather than guessed as failures and resent. This protects against duplicates, while B4 documents its missing availability/recovery workflow.

These are tested/reviewed properties within the inspected paths, not a certification of all security, broker rules or loss prevention.

## Verification and reproducibility

Fresh audit results:

- `npm test`: **413 passed, 0 failed**, including risk, execution, context receipts, auth, notification and watchdog cases.
- `npm audit --json`: **0 known dependency advisories** in the resolved dependency graph. This is not a source-security assessment.
- Broker audit subset: **121/121 passed**, plus five synthetic behavioral probes against unchanged source.
- Research probes reproduced timestamp, run collision, storage-capacity, notification replay and completion-validation conditions.
- Operations probes reproduced quota counts, observation race, incident capacity, partial-device retry, stale-symbol health and backup-key readiness conditions.
- UI fixture reproduced missing foreground refresh.
- All three fresh native workerd/D1 checks exited 0: watchdog scheduling/receipts/failure-recovery notifications; actual passkey ceremony through the isolated live adapter including double-tap, lost response, partial/final fills and MCP opt-in; and push encryption/auth reuse/redirect protection. Credentials and all broker/push responses were synthetic or intercepted. Logs: [watchdog](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-watchdog-runtime.log), [live flow](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-live-runtime.log), [push](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-push-runtime.log).
- Live reads verified deployment, account/configuration/calendar/open-order summaries, Oracle process/isolation state, Claude schedules/usage/permissions and existing health. Raw credentials were not printed in this report.

Local probe commands (all broker/push responses synthetic; no live sends):

```sh
cd /Users/mahin/alpaca-claude-trader/cloud-review
node .local/audit-probe-broker-2026-11-16.mjs
node .local/audit-probe-research-2026-11-16.mjs
node .local/audit-probe-ops-watchdog.mjs
node .local/audit-probe-ops-backup.mjs
```

Supplemental reports contain exact reproduction assertions and further source references: [broker](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-broker-2026-11-16.md), [research](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-research-2026-11-16.md), [operations](/Users/mahin/alpaca-claude-trader/cloud-review/.local/audit-ops-2026-11-16.md). Supporting evidence and logs are in the private `.local` directory; do not publish that directory wholesale because it also contains unrelated private setup material.

## Repair order and acceptance criteria

1. **Restore draft readiness:** fix A01, align timestamp contracts (R1), expose actual drafting budget/blockers (R6), and verify a timed research/draft run. Acceptance: completed receipt, expected report/card, physical phone receipt; no order execution implied.
2. **Make notifications durable:** transactional report/card and order-event outbox (R4/U2), per-device retries (OPS-04), sensible expiry (OPS-05), quota-bounded watchdog work (OPS-01), and foreground refresh (U1). Acceptance: synthetic crash/restart, transient failure, offline-window and simultaneous-incident tests preserve the right alerts without duplicate trades.
3. **Complete credential retirement:** remove/rotate retired Oracle broker credentials (A02) with coordinated current Worker verification. Acceptance: old credentials no longer authenticate, current Worker account identity still matches, and backup needs only monitor/push authority.
4. **Repair monitoring correctness:** atomic observations/incidents, active-capacity reservation, stale-subject lifecycle, readiness coverage and backup signing validation (OPS-02/03/06/07, G2). Acceptance: deterministic concurrent/outage tests and bounded storage/resource use.
5. **Add safe operator recovery/accounting:** UNKNOWN resolution, pause/revoke controls, actual fill/correction ledger (B1/B3/B4/U3). Acceptance: no automatic uncertain resubmission; recovery requires auditable evidence and fresh decisions where needed.
6. **Resolve operating-policy decisions:** standing protection, heartbeat execution gating, settled-funds requirements and account-wide turnover scope (B5/B6 and broker boundaries). These change trading behavior and should be made explicit, not smuggled into bug fixes.
7. **Longer-run reliability:** scheduled-slot identity, report/archive headroom, evidenced completion, model-budget behavior, deploy/restore rehearsal and performance measurement (R2/R3/R5/R8/G1/G3/G6/G7).

The system is deployed and has working components. It is not yet supported by evidence for “everything ready,” “every outage reaches my phone,” or “will make money tomorrow.”
