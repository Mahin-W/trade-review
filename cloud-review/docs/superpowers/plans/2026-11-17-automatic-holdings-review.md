# Automatic holdings review implementation plan

**Goal:** Every successful open-market hourly Claude run privately evaluates all current holdings and may create evidence-supported sell or trim cards, without a trade quota or manual nudging.

**Architecture:** Keep public research before private account access. Augment the first empty-symbol account-context call with compact Alpaca observations for all holdings (maximum 50; explicit failure above the bound). Save an immutable private snapshot with an authenticated evidence URL. Claude may then use its second context call for up to three selected buy/sell/trim candidates; order creation and owner approval retain existing freshness, cash, quantity, protection and turnover checks. No new MCP tool or input-schema permissions are needed.

**Tech stack:** Cloudflare Worker/D1, existing Alpaca read adapter and MCP tools, JavaScript node:test, Claude saved schedules.

## Scope and decisions

- User explicitly authorizes automatic holdings review and optional sell cards. Existing opt-in already authorizes holdings and quotes to the connected Claude account. All data requests stay at the broker; holdings never enter public web searches.
- All holdings receive compact quantitative observations in one private pass, rather than rotating only three held symbols over multiple days. Claude retains the decision; metrics are not trade signals or forecasts.
- Existing private/public staging remains enforced. Quiet public markets must not skip the portfolio pass. A brief sourced public report precedes that pass; failed essential evidence remains a failed/partial review, never an invented success.
- Whole-portfolio data are research evidence, not execution evidence. Candidate context is fetched separately and execution still rechecks within ten seconds.
- Existing positions are not asserted to be old strategy tax lots. Native stop reservations remain respected and no stop is automatically cancelled.
- At most three total optional cards per run. No automated approval, forced minimum count, arbitrary sell thresholds, loss-based liquidation, borrowed funds, or prospective sale proceeds.

## Tasks and ownership

1. **Bounded portfolio market reader — practical_skill agent.** Extend `src/market-data.mjs` through a separate internal `readPortfolioMarketData` entrypoint that accepts up to 50 broker-derived symbols, preserves the public five-symbol maximum, excludes current-day bars, uses IEX and existing definitions, returns no raw bars/news and bounds bytes/pages/time. Regression tests cover 29/50 holdings, pagination ordering, empty/over-limit input, unknown or malformed symbols, missing/stale/partial data and no write/third-party endpoint.
2. **Private snapshot and MCP integration — notification_diagnostics agent.** Add `src/portfolio-review.mjs`, migration `0019_portfolio_reviews.sql`, first empty-symbol context enrichment in `src/trade-mcp.mjs`, and narrowly admit the same-run, same-account snapshot source for held-symbol sell/trim proposals in `src/research-runs.mjs`. Store no keys or account IDs in returned content. Snapshot schema bounds and immutable evidence must be verified. Keep source permission closed for unrelated URLs/runs/symbols, buys and unavailable data. Own backend tests.
3. **Prompt contract — qr_diagnosis agent.** Update hourly template and six generated prompts so a successful run always performs the private portfolio pass, evaluates every returned holding, selects zero to three optional candidates, explains hold/sell/trim reasoning briefly, handles missing evidence honestly and uses the private snapshot source only for supported holdings exits. Morning stays report-only. Update meaningful contract tests and documentation; root saves actual Claude schedules.
4. **Authenticated evidence view and release — root.** Add owner-authenticated GET for immutable snapshot evidence, strict ID/scope/error behavior, schema deployment gate and route regression tests. Run targeted tests, then exact full release checks with intercepted broker writes. Apply migration, deploy, verify hosted security/assets and unchanged MCP metadata. Save/read back six Claude prompts. Perform read-only live context verification without creating cards or orders; observe a scheduled run when available.

## Verification and completion

- Failing feature/security regressions must be observed before implementation, then pass.
- Concurrent code ownership is explicit. No Git metadata exists here; do not fabricate commits.
- Full release tests exercise fake broker execution only. Live verification performs reads and research receipts, never order approval or cancellation.
- Report exact deployment/test evidence, successful snapshot scope and saved-schedule status. Do not equate a fetched portfolio snapshot with an independently verified investment decision or phone delivery.

## Additional user requirements, November 17 evening

- Four tabs exactly: Holdings (default), Claude Proposals, Status & Alerts, Research. Holdings contains every position returned by Alpaca, including positions predating this app, plus manual buy/sell review. The proposals tab contains only durable Claude-origin active reviews with a visible reason and exact terms. Operational controls and notification setup belong in Status & Alerts.
- Holdings displays broker average cost, current position mark, value, unrealized dollar/percentage P&L, available shares and holding age when known. Current broker position responses do not establish acquisition dates; show Unknown rather than invent a date from an app order or infer tax lots. Refresh through the live broker API, with no hardcoded production portfolio. Price marks remain separate from execution quotes.
- Manual Sell refreshes broker availability and prefills exact available quantity without submitting or guessing a limit. Preserve unsaved tickets, session/offline protection, explicit order review and separate user approval. Existing source/rationale fields remain required under the established payload contract.
- Existing holdings take priority in Claude's private assessment. Supported exits may be based on current allocation or relative weakness without a fresh headline. Old age or a red P&L alone is not an exit trigger; no forced sell quota or automatic approvals.
- Diagnose the failed 3 PM run: Claude attempted newsroom URLs not observed in prior search/fetch results. Fix source ordering in every saved prompt so a core primary source is discovered and opened before optional indicators consume the budget. Do not rewrite the immutable failed receipt or represent a saved prompt as an observed successful scheduled run.
- Backend UI owner: notification_diagnostics. Frontend owner: qr_diagnosis. Source-order/exit-priority prompt owner: practical_skill. Root owns synthetic local browser checks, final release, hosted verification and actual schedule saves. Each agent reviews the other's boundary where possible; no real order is submitted in tests.

## Final holdings detail refinement

- The user clarified that the primary card must use total purchase cost for the remaining shares (`cost_basis`), current total worth (`market_value`), dollar P&L (`unrealized_pl`) and separate percentage change (`unrealized_plpc` multiplied by 100). Remove the redundant value field. Move average purchase price and current price per share into an expandable detail view. Total cost basis is not all-time gross cash spent after sales or broker basis adjustments.
- Load detail data on demand through an owner-authenticated GET, verifying the requested symbol is currently held. Use bounded read-only Alpaca dividend activities and related headlines, with source windows, possible delays, unavailable/partial states and no made-up yield. Dividend payment records are separate from unsold-position P&L and are not a total-return calculation.
- Recent review information comes only from stored private portfolio observations or durable Claude proposal receipts; absence of a saved hold assessment must not be presented as an actual Claude evaluation. No new model run, paid provider, trade authority or approval is introduced.
- Local synthetic fixtures remain under `.local`, outside the deployed `public` assets. Production positions and valuations are fetched from Alpaca automatically, with the current mark's timing limitations explicit.
- Add exact numeric sorting in both directions, symbol search, and whole-open-portfolio summaries. Filtering the visible rows does not change the full portfolio totals. Missing values sort last and are never silently summed as zero. Daily dollar P&L uses Alpaca's current-position intraday values; aggregate daily percent uses the aggregate implied daily basis, not an average of stock percentages or a claim of account performance including closed trades.

## Apple Stocks reference and dark mode

- The user supplied an Apple Stocks-style compact dark list with small sparklines and requested a dark interface. Use a compact symbol/total-worth/period-movement row with accessible expansion for the complete position details. Preserve four tabs, manual review controls, clear proposal reasons and independent operational status.
- Add shared price-history ranges 1H, 1D, 1W, 1M, 3M, 1Y and 5Y from bounded, current Alpaca requests for the verified holdings. Price chart timeframes and percentage movement are separate from actual position P&L. No calculation may pretend the current share quantity was owned throughout a historical period.
- Charts use actual observed price points only, with explicit IEX feed, split/spin-off adjustment, regular-session scope where applicable, observed date range and missing/partial labels. Intraday ranges use the official latest session; do not draw fictional prices over closures or stale-data gaps. Incomplete bars are excluded. No paid provider or model call is introduced.
- History backend owner: practical_skill (`src/holding-history.mjs` and tests); frontend owner: qr_diagnosis; independent backend review: notification_diagnostics; routes, runtime verification and deployment: root.
