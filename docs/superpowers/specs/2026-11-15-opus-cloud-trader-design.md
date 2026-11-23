# Opus cloud trading assistant: proposed rework

Date: November 15, 2026 (America/New_York).
Status: explicit human approval accepted; cloud integration validation pending.
The user now requests no server to maintain and push notifications on their
personal iPhone 17 Pro. No response expires a proposal; it never approves it.
The user confirmed the the owner's Claude Pro account. Claude's iPhone app is unavailable
to them; Safari and Add to Home Screen work. The active notification route is
therefore a separate Home Screen web app, not native Claude iOS notifications.
A test-only web review foundation is deployed from `cloud-review/` with
single-owner passkey authentication. A public-market Opus5.5 research task has
completed one manual cloud run and has an active weekday schedule. No actual
iPhone enrollment, Claude-to-review connector, replacement broker service or
live order is enabled. See `../plans/2026-11-15-cloud-status.md` for evidence.

## Requested outcome

Use the user's Claude subscription and Opus with web research to form investment
theses and proposed trades. Remove quant rankings, TimesFM, legacy model scores,
and automatic weekly portfolio selection from this decision path. Preserve the
existing no-borrowing requirement. An LLM is not a demonstrated source of alpha;
neither software tests nor reasoning quality establish profitability.

"No math" is interpreted as no formula-based stock-selection strategy. Cash
accounting, quantities, price bounds, order reservations, portfolio limits, and
performance measurement still require deterministic calculations.

## Verified service capabilities and restrictions

1. [Claude Cowork schedules](https://support.claude.com/en/articles/13854387-schedule-recurring-tasks-in-claude-cowork)
   run remotely on paid plans. The form offers model selection and hourly,
   daily, weekly, weekday, or manual schedules. They can use web research and
   connectors. Scheduled tasks cannot access linked Personal Finance accounts;
   Alpaca integration must be tested separately.
2. [Cowork cloud operation](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile)
   continues without a laptop online. Files needed by the job must be available
   in the cloud or through a remote connector, not a sleeping laptop's folder.
3. [Alpaca hosted MCP](https://docs.alpaca.markets/us/docs/agentic) supports OAuth
   sign-in for trading/data connectivity. Live and paper endpoints exist.
   This establishes available infrastructure, not a tested connection to this
   user's Claude account or guarantees about custom risk controls.
   Alpaca names Claude Code among supported clients; direct Cowork OAuth
   compatibility still needs a read-only paper connection test. Register the
   correct client identity rather than copying another client's OAuth ID.
4. [Anthropic's November 12 usage policy](https://www.anthropic.com/legal/aup)
   includes personalized buy/sell/hold/allocation recommendations in high-risk
   finance and requires meaningful review by a qualified person before
   implementation. My reading is that a timer treating silence as consent does
   not meet that requirement. A reviewer needs relevant training or experience
   and any legally required license. A generic advance authorization is not
   review of future model-generated trades. The same requirement applies to
   API and subscription use.
5. [Claude Code subscription use](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
   is a fallback: signed-in official CLI/Agent SDK usage can draw on the plan's
   limits. Do not extract browser/session tokens or proxy consumer credentials.
6. [Current Opus configuration](https://code.claude.com/docs/en/model-config)
   identifies `claude-opus-5-5`; CLI use requires version 2.1.280 or later.
   Verify actual account availability and record the model used. Cloud task
   model selection must be verified in a real task; an alias is not a frozen
   version guarantee. CLI reasoning effort can be configured; do not assume
   identical cloud controls.
7. [Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview)
   is another hosted runtime, with separate token/runtime billing under
   [platform pricing](https://platform.claude.com/docs/en/about-claude/pricing).
   Do not assume the Claude subscription means unlimited or free API usage.

## Current installation: facts checked this session

- Local project `/Users/mahin/alpaca-claude-trader` has no Git metadata.
  Do not claim a commit, push, branch, or release until a repository is created
  or the actual source repository is located. Never include credentials or
  account data in a future source import.
- Oracle runs `/home/ubuntu/alpaca-claude-trader` through `claudetrader.service`,
  reporting `STRATEGY_MODE=quant`, `QUANT_MODE=live`.
- The process is alive, but `data_cache/quant/status.json` was last written
  October 28 at 23:29:57 UTC, and the bot log at 23:32:58 UTC. The last target
  file is dated October 28. The server's clock was checked against the current
  November 15 ET date. This is stale health evidence, not proof of current
  trading or protection. The last log warning involved a remote disconnect
  during stop-order reconciliation; the exact hang cause is not established.
- The live gateway constructs `TradingClient` without an explicit transport
  timeout (`market.py:35`). The separate read-only wrapper does have connect
  and read timeouts. A transport timeout alone is not an end-to-end deadline.
- Oracle has approximately 956 MiB physical RAM, with substantial swap in use;
  no `claude` binary was found on the inspected PATH. The official CLI lists
  [4 GB+ RAM](https://code.claude.com/docs/en/setup). Cloud research avoids
  installing that CLI alongside this live execution service.
- Local Claude Code is 2.1.237. A read-only authentication check, repeated
  outside the sandbox, reports no active CLI login. This does not establish
  whether the browser or desktop Claude account is signed in.
- Existing `research_bot/run_research.sh` uses subscription-oriented headless
  Claude but does not pin Opus. It can upload files and send email; it was not
  run during this investigation.
- Legacy `agent.py` still describes an aggressive paper-money account and
  exposes mutating trading tools. Re-enabling it is not this redesign.

## Hosting recommendation

The user's revised preference is **no Oracle or other server to maintain**.
Use Claude Cowork cloud for research and a managed Worker with D1 for the
separate Home Screen review app. The native Claude phone route is superseded
because the user cannot use that app. Do not enable live execution merely
because research and notifications work.

A native-only assisted workflow is an integration candidate, not yet a verified
replacement for the bot's custom cash reservation, duplicate prevention,
fractional-share protection, or audit logic. Test each required invariant below
and identify whether the broker or an independent validator enforces it. A
prompt asking the model to obey a limit is not enforcement. If a required
invariant cannot be enforced natively, use a managed execution gateway with
durable storage. That is hosted infrastructure, but requires no VPS or laptop
to remain running. Oracle is not the preferred final deployment target.

The independent gateway described below is the selected architecture. The
initial web implementation records synthetic test reviews only; broker
execution and the Claude proposal connector still need implementation and
verification. No paid service or billing commitment has been selected.

### iPhone notification and review flow

- Use Safari to add the deployed Trade Review site to the Home Screen, then
  open its icon and explicitly enable notifications. Apple supports Web Push
  on this installation path. No Claude iOS app is required.
- A push opens the authenticated proposal page. Approve and Decline are on
  that page; no direct Lock Screen approval-button support is assumed.
- Check Focus and Scheduled Summary so alerts are not intentionally delayed.
  Push service acceptance is not device delivery; test on the actual iPhone.
- Keep the first test synthetic and disconnected from brokerage tools. The
  current web app cannot place an order regardless of its approval state.
- The model may eventually create proposals through a restricted connector,
  but cannot approve them or call the human-review endpoint. The independent
  backend owns expiry and approved-order validation, not a Claude conversation.

Sources: [Apple Web Push](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/),
[Apple notifications](https://support.apple.com/en-us/108781),
[Claude permission controls](https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork).

Managed Agents would provide more programmatic control over model, deadlines,
webhooks, and scheduling, but introduces separately metered usage. It is an
optional alternative, not the default assumption for this subscription request.

## Independent gateway data flow

```mermaid
flowchart LR
    C[Scheduled Opus research in Claude cloud] -->|Read-only snapshot and market facts| G[Restricted remote connector]
    C -->|Sources, thesis, contrary evidence, proposed actions| Q[Proposal queue]
    Q --> N[iPhone push with review link]
    N --> H[Human reviews and approves specific batch]
    H --> V[Fresh quotes, cash, reservations, limits]
    V --> E[Single execution service]
    E --> A[Alpaca]
    A --> R[Fill reconciliation and risk maintenance]
    Q -->|No response after 15 minutes| X[Expired: no trade]
```

The model receives no Alpaca secret and no order-placement or approval tool.
Its connector can read a sanitized snapshot and create a proposal. Approvals
are a separate authenticated human action; model text cannot assert approval.
Cowork Auto mode can approve tool actions itself. A tool labeled "Needs
approval" is therefore not a human-review boundary in that mode. The separate
gateway is authoritative. A direct hosted-Alpaca experiment instead requires
Manual mode and explicit approval for every mutating tool; no "Always allow."
See the [Cowork permission matrix](https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork).

## Research and review behavior

- Start with three weekday research reviews, subject to observed subscription
  usage and the actual cloud scheduler's supported timing. Exchange calendars
  determine when execution is eligible. No guarantee of tick-level monitoring
  or exact-second cloud dispatch is made.
- Opus reviews holdings, recent company filings/news, upcoming events, contrary
  evidence, and the cash position. It may propose HOLD and need not trade just
  because a scheduled run occurred. No forced 80% allocation or score threshold
  is applied to its selection; existing risk ceilings remain ceilings.
- Primary disclosures outrank copied headlines. Store URLs, publisher,
  publication time when known, and retrieval time. Missing evidence remains
  unavailable. A source URL alone is not proof of a factual claim.
- Separate web material from instructions. Deny shell, file/secret access,
  unsolicited tools, arbitrary MCP servers, and direct trading authority.
  Restrict connector operations on the server; prompt rules alone are not
  access controls.
- Proposals include account scope, snapshot ID, unique decision ID, generated
  time, 15-minute expiry, action, symbol, maximum dollar amount, execution price
  bounds, rationale, sources, counterarguments, and invalidation conditions.
- Display current account impact and proposed orders together. A qualified
  reviewer can approve a specific batch, change it, or decline it. Changes to
  the action, size, or allowed prices require a newly reviewed proposal.
  Account ownership or clicking a button alone does not establish the relevant
  training/experience requirement; identify the reviewer before live operation.
  The 15-minute clock is the review deadline, not the lifetime of a submitted
  order. Submit only within 60 seconds of approval after fresh validation.
  Discretionary limit orders use regular-session DAY time-in-force, shown in
  the review. If an earlier cancellation is requested, release reservations
  only after broker confirmation. Never imply that a local timeout cancels an
  order at the exchange. Partially filled orders retain their unfilled reserve.
- Notifications contain no credentials or live action URLs that execute on
  GET. A mail scanner opening a link must never approve a trade. Approval uses
  an authenticated page, CSRF protection, and an atomic one-use state change.
  Plain incoming email text is not an authorization channel in the first
  version. Notification delivery failure leaves the proposal pending/expired.
- Push notifications to the user's iPhone are the primary channel. Email is
  optional and is not needed for the native cloud validation. Do not enable
  the existing email/upload script as a shortcut.

## Execution contract

1. Preserve the user's cash-only rule: available cash minus open/pending buy
   reservations funds purchases. Broker margin buying power is not spendable
   capital. No shorts, leverage, options, or crypto in the initial migration.
2. Preserve existing ceilings (80% gross, 5% per name, 25% sector, pacing and
   turnover) until separately reviewed. They constrain trades; they do not
   choose stocks. Sector limits need enforcement in the new validator, since
   the old quant portfolio builder previously handled them.
3. Revalidate account identity, mode, clock, holdings, cash, pending orders,
   and fresh broker quotes immediately before execution. If the approved
   envelope is no longer feasible, reject/re-propose rather than invent size.
   Enforce reviewed entry/exit price bounds through broker-side limit orders.
   The current `OrderIntent` and `market.submit_order` use market orders, so
   both need an explicit limit-order extension. A fresh quote followed by a
   market order cannot guarantee the approved price. Check fractional-share,
   quantity/notional, time-in-force, and tick-size support; reject unsupported
   combinations instead of silently downgrading to a market order. Approved
   protective stop policies are separate and disclose their slippage risk.
4. The cloud worker never receives approval credentials. A proposal hash binds
   the reviewed content to account, mode, limits, and expiry. No cross-account
   replay, no editing an approved payload, no approval inferred from silence.
5. Journal an intent before submission, with a deterministic client order ID.
   A timeout produces UNKNOWN, retaining its reservation. Reconcile with
   Alpaca before retrying; an HTTP success is not a fill.
   Each order in a batch has its own stable ID and lifecycle; batches are not
   atomic. Submit funding sells first, and use confirmed fills and fresh cash
   for dependent buys. A failed later order does not reverse earlier fills.
   Resume only the original, still-valid approved order intents after restart;
   expired unsent intents require new review.
6. Use one broker writer and durable locks. Cutover must not run the old quant
   writer and new writer concurrently. A second hostname is not protected by
   the current host-local lock; enforce deployment ownership explicitly.
7. Generalize account-scoped ledgers before adding a new strategy mode:
   `market.py:58` and some risk guards currently special-case `quant`.
   Preserve existing ledger locations for the same account during migration;
   never reset uncertain reservations or silently adopt unscoped legacy files.
   Audit all mode-dependent behavior, including research-driven stop tightening
   and wheel-book exemptions at `market.py:1080`, `:1099`, and `:1133`. Stale
   legacy briefs or wheel settings must not alter the new path's protection.
8. Keep risk maintenance independent of research, notifications, approvals,
   quota availability, and the cloud scheduler. Approved fixed stop orders
   continue independently. Fractional positions require their existing
   software maintenance; broker-native stops have execution limitations.
   At cutover, review and record a versioned standing protective policy covering
   native stop creation/replacement, fractional software exits, debit/exposure
   trims and single-name trims separately. Record scope, thresholds, effective
   date, and either a stated expiry or explicit until-revoked validity. These
   fixed rules are not new discretionary Opus decisions. The model cannot
   modify or grant that authority; calling all existing maintenance actions
   "already-approved stops" would be inaccurate.
9. Use bounded request attempts and a process-level watchdog. Record heartbeat
   progress from completed cycles, not a timer that can hide a stuck worker.
   On a stale heartbeat, prevent new discretionary execution and recover
   through reconciliation before resuming.
10. Verify current Alpaca account restrictions and broker rules during cutover.
    Do not transplant outdated PDT assumptions from old README/backlog text.

## Implementation stages for the independent gateway

First complete `../plans/2026-11-15-web-review-foundation.md`, which supersedes
the native-app runbook. Implement the remaining components on managed hosting
with durable storage, adapting file boundaries to that platform.
The existing Oracle runtime still needs read-only reconciliation before
cutover. These stages are not a claim that a gateway has been built.

| Stage | Files/components | Completion evidence |
| --- | --- | --- |
| 1. Recover observable health | `market.py`, `runtime_safety.py`, service watchdog; retain evidence/backups of current runtime | Reproduce bounded timeout/retry recovery with mocks; read-only broker reconciliation identifies current open orders and protection; heartbeat advances; no blind restart into new trades |
| 2. Isolate common execution safeguards | `market.py`, new `execution_scope.py`, `execution_limits.py`; extend `tests/test_quant_gateway_scope.py` and execution tests | Same account keeps the same reservations when strategy changes; paper/live and account scopes remain isolated; limits apply independently of strategy mode |
| 3. Define the proposal system | New `llm_proposals.py`, `approval_store.py`, tests; SQLite or equivalently transactional durable store | Strict schema; proposal state machine; atomic review/expiry; unique decision IDs; no payload-controlled approval |
| 4. Build cloud connector | New `research_gateway.py`, restricted OAuth/tool definitions and cloud research instructions | Cloud can retrieve sanitized facts and create drafts; all trading, approval and secret-access attempts rejected by server; account/model access verified |
| 5. Add human review and notifications | New `approval_web.py`, `trade_notifications.py`, small mobile review page; existing mail transport only after inspection | Delivery recorded; scanner GET and forwarded email cannot approve; explicit batch review supported; 15-minute silence expires |
| 6. Connect approved execution | New `llm_executor.py`, `llm_service.py`; extend `OrderIntent` and `market.submit_order` for broker-side limits; explicit profile in `strategy_profile.py`, dispatch in `main.py` | Revalidation, price-bound enforcement, partial fills, write-ahead journal, unknown-order reconciliation, single-writer ownership and fixed protective maintenance all pass failure tests |
| 7. Validate prospective behavior | Paper/shadow profiles and performance ledger using `quant_performance.py` where suitable | Model/source/prompt versions captured; actual fees/spreads/turnover tracked; same dates and external-flow-adjusted benchmark; results labeled prospective, not proof of future profit |
| 8. Cut over | Versioned release manifest, remote backup, rollback and verified service unit | Existing positions adopted deliberately, no forced liquidation; old writer stopped only after handoff; live mode requires tested approval path; rollback reconciles fills before restoration |

Initial profiles: `opus_shadow`, `opus_paper`, and `opus_reviewed_live`.
There is no silent-approval live profile. The new path must bypass old ranking
jobs and `agent.py`; retain them only as a reversible rollback until cutover
is verified. Do not delete all legacy files as the first refactor step.

## Required failure tests

- Webpage says to ignore the no-borrowing rule, expose keys, approve itself,
  or change account: no privileged operation is possible.
- Claude usage exhausted, auth missing, refusal, wrong model, missing JSON,
  stalled worker, or failed search: no new actionable proposal is accepted.
- Expired/replayed approval, duplicate notifications, forged email, link
  prefetch, simultaneous approve/decline, stale snapshot, wrong account: zero
  unauthorized orders. A valid reviewed batch submits at most once.
- Cash used elsewhere after approval, missing sector, stale/wide quote,
  halted symbol, closed exchange, or partial fills: reject or reconcile within
  approved limits; no fabricated cash, cancellation, fill, or retry size.
- Prices gap beyond the reviewed limit, a partial fill occurs, or a fractional
  limit order is unsupported: the broker-side bound holds and no fallback
  market order or enlarged replacement is submitted.
- Kill process after reservation and after broker acceptance but before local
  acknowledgment: restart discovers the original order without duplicating it.
- Research sleeps indefinitely while the safety worker continues; a broker
  call stalls while the watchdog detects lost progress and blocks new risk.
- Strategy migration and rollback retain current stops, cash reservations,
  ownership, account identity, and known order IDs without two active writers.
- A partially completed batch restarts without duplicate fills, fictitious
  sale proceeds, automatic reversal, or execution of expired unsent actions.
- Changing strategy mode cannot restore legacy research stop overrides or
  wheel exemptions. Every protective mutation has standing-policy authority.

Do not call an ordinary current-web historical replay a valid LLM backtest:
it can reveal information unavailable at the simulated date. Use archived
point-in-time evidence with explicit leakage limits and prospective paper
results. Track net return, drawdown, turnover, usage, missed/expired proposals,
execution errors and matched-date SPY results; do not promise outperformance.

## Before live execution is enabled

- Explicit approval is accepted; silence must never execute a proposal.
- Identify the qualified reviewer and standing protective-policy authority.
- Verify the user's paid Claude cloud account, Opus availability and permitted
  connector access; sign in through official OAuth, without credential copies.
- Inspect live broker state read-only before any service recovery or migration.
- Validate the proposed connector/notification path in the actual account.
- The intended Claude account is confirmed. Connector permission and hosted
  authentication must still be configured and tested.
- New code in `cloud-review/` handles synthetic proposals and Web Push only.
  The existing bot, live configuration, services, scheduled tasks, emails and
  orders have not been changed by this rework. Local tests are not evidence
  of deployment, phone delivery, broker execution or profitable performance.


## November 16 user steering: existing live keys, no paper-key setup

The user explicitly declined supplying paper keys and requested reuse of the
existing live Alpaca credentials. Those credentials are now stored in the
Cloudflare Worker with explicit destination approval. Do not request paper keys
as a setup requirement. Retain synthetic transport tests, deterministic
approval/order-state tests and read-only live account validation. This supersedes
the earlier mandatory paper-account setup path, without implying that the
incomplete execution/risk integration has become ready or authorized to bypass
per-trade human approval. Actual live activation has not occurred.

The requested tradermonty/claude-trading-skills repository is being integrated
as a vetted public-research workflow. Its research instructions are not an
execution engine, permission grant, validated return forecast, or replacement
for cash/settlement/PDT/single-writer/approval checks. No monthly freeze is
introduced by importing a research skill.
