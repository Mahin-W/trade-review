# Phone-approved live execution implementation record

**Goal:** A specific, authenticated phone approval may attempt its exact reviewed
Alpaca DAY limit order once if fresh checks pass, using the existing encrypted live credentials.
User has explicitly authorized implementation; no further design approval gate.

**Architecture:** Keep research, pending drafts and human decisions separate.
Use the existing immutable trade journal and account-wide active claim. A fresh
double-read of broker cash, quantities and open-order state must agree before
submission. All uncertainty preserves reservations and permits lookup only.
The agent's tests intercept broker writes; actual orders require the user's phone.

**Tech stack:** Existing Cloudflare Worker, D1, passkeys, plain JS mobile UI and
Alpaca Trading API. No new paid provider or paper keys.

**Checkpoint — November 16, 2026, 19:33 ET:** The actual HTTP422 cause was
identified: this options-disabled account rejects an options-level update.
The corrected conditional request succeeded on the real account; 1× maximum
buying power and no-shorting are verified. No order was sent or canceled.
The app's activation record and Claude opt-in remain pending because Mac
sign-in requires the owner's iPhone passkey. No auth bypass was added.

- [x] Extend `src/alpaca.mjs` with explicitly gated live DAY limits, exact
  fractional quantities (<=9 decimals), account configuration reads and a fixed
  cash-only configuration PATCH available only to authenticated activation.
- [x] Add `src/live-execution.mjs` using the real journal hash, stable client ID,
  exact decimal reservations, immutable approval and 60-second dispatch window.
  Test duplicate approvals, concurrent claims, crashes, timeout/404 recovery,
  partial fills, broker mismatches and terminal-state monotonicity.
- [x] Add `src/live-risk.mjs` and `src/live-trading.mjs`: broker restrictions,
  numeric cash ceiling, long-only available shares, independent asset policy,
  80% gross/5% name/25% sector ceilings and existing 20% daily/2% slice pacing.
  Broker account restrictions and current server-owned policy gate submission;
  absent legacy PDT fields are not invented or treated as a permission grant.
- [x] Mount owner-only trade creation/review/activation routes. Browser or model
  cannot select account, mode, policy, approval time, or execution controls.
  Read/refresh/reconcile and scheduled callbacks never submit an order.
- [x] Add a separate phone ticket, immutable review and precise order states.
  Keep synthetic cards labeled. Clear private state on logout; no write retries.
- [x] Add restricted proposal/context/receipt tools only behind explicit owner opt-in;
  existing research capabilities never approve or execute.
- [x] Complete the legacy single-writer cutover at `2026-11-16T17:33:21Z`:
  stop and disable the main and shadow writers without canceling or changing
  existing protective orders. Deploy the gated flow and verify negative and
  authenticated fixture paths.
- [x] Update all seven Opus 5.5 schedule prompts for optional context and pending
  proposals after owner opt-in; preserve Claude's Manual permissions. Morning
  research remains at 09:00 and intraday research hourly 10:00–15:00 Eastern on
  weekdays. None of these schedules can approve or submit a trade.
- [x] Deploy the optional-options-metadata compatibility fix.
- [ ] Have the owner retry **Enable cash-only trading** and verify the returned status.
- [ ] Have the owner separately choose **Allow Claude trade drafts**, then verify
  live discovery and use of `get_trade_context`, `create_trade_proposal` and
  `get_trade_proposal_receipt` through Claude. These tools cannot activate,
  approve, submit or cancel an order.

Activation requests maximum buying power of 1× and no short selling; options
are excluded structurally from Trade Review. Absent broker options metadata is
not proof of globally disabled options. These settings neither convert the
account to a cash account nor establish settlement of funds. Reported cash and
non-margin buying capacity bound purchases without implying settled-cash proof.

Only **Approve & send to Alpaca** on the exact saved phone review attempts its
order once, subject to fresh checks. Silence, passkey login, notification taps,
refresh, scheduled callbacks and repeated decisions never authorize another
submission. Reloading does not resume an APPROVED trade. UNKNOWN preserves
reservations and permits lookup only; broker acceptance is not proof of a fill.

Verification: full Node tests, packaged workerd+D1 integration with all external
broker writes intercepted, native push smoke, hosted asset/auth/MCP checks, and
read-only live account preflight. The unit and native runtime checks placed no
real orders. No simulated fill proves real execution,
profitability, uninterrupted service, or market-data completeness.
