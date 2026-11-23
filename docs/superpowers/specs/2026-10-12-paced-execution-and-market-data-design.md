# Paced execution, market-data, and forecasting research design

Date: 2026-10-12

## Purpose and evidence boundary

The live account currently reaches its configured 20% daily turnover allowance early in the session because the executor releases the full allowance at the open and can submit one routine intent every service cycle. This design changes when routine rebalance orders become eligible, improves quote freshness and provenance, and creates a separate research path for new data providers and forecasting models.

The design does not claim that any strategy will be profitable or beat the S&P 500. Execution pacing can reduce avoidable opening-auction exposure and spread costs, but it cannot turn an unprofitable signal into a profitable one. Forecasting models enter the live path only after transaction-cost-aware, leakage-resistant evaluation and a shadow period.

## Approaches considered

### 1. Paced execution with Alpaca data only — selected for the first release

Use Alpaca's official exchange calendar and real-time quote stream to pace the existing deterministic monthly portfolio migration. This has the smallest operational surface because the broker and credentials already exist. The implementation must verify the account's market-data entitlement before selecting SIP or IEX. It must not assume that the account includes paid SIP access.

Trade-off: free IEX data covers one venue and the free stream has a symbol limit, so it may not provide representative quotes for every target in a portfolio of up to 40 names.

### 2. Paced execution plus a second market-data provider

Add a normalized provider interface and use Massive as a reference/backfill provider. Massive offers an official MCP server for research and direct REST/WebSocket APIs for software. MCP is suitable for human or agent research; the live execution loop must use a direct, pinned API client so an LLM or MCP outage cannot determine whether an order is sent.

Trade-off: delayed plans help research but cannot validate a live quote. Real-time consolidated data is a recurring cost that is large relative to the current account. No subscription may be purchased or enabled automatically.

### 3. Put TimesFM in the live decision loop — rejected

Google's current TimesFM-3 is a general zero-shot time-series model with multivariate support. Google's published benchmarks do not establish stock-trading alpha, net profitability, or suitability for real-money order timing. A model prediction also adds data, compute, and failure dependencies to the order path.

TimesFM-3 remains a shadow research candidate. If its official checkpoint is not available in a stable, pin-able form, TimesFM-2.5 may be used as a benchmark without implying that it is equivalent to TimesFM-3.

## Selected architecture

The live system remains deterministic and is split into four bounded components:

1. **Signal policy:** the existing monthly momentum/defensive policy produces portfolio target weights from completed daily bars. It does not react to intraday noise.
2. **Market-data adapter:** normalizes calendar sessions, quotes, and bars from approved providers. Every observation carries provider, feed, symbol, exchange timestamp, receive timestamp, and validation status. Missing, stale, crossed, nonfinite, or internally inconsistent observations remain unavailable; they are never zero-filled or silently forward-filled.
3. **Pacing controller:** converts the daily turnover ceiling into a time-dependent cumulative allowance and decides whether a routine order is eligible. It cannot increase the configured daily turnover limit, gross exposure limit, name/sector caps, buying-power limits, or PDT guard.
4. **Order and risk layer:** the existing reconciled order ledger and broker submission path remain the sole order gateway. Emergency risk exits and protection maintenance remain independent of routine pacing.

TimesFM and any other predictive model run in a fifth, disconnected research component. It reads recorded, provenance-labeled data and produces evaluation artifacts. It has no broker credentials and no import path from the live executor.

## Routine execution schedule

The exchange calendar supplies the actual session open and close, including half-days. All intervals are derived from that session rather than fixed UTC times.

- Emergency stops, broker protection maintenance, account blocks, reconciliation failures, and mandatory risk reductions are processed on every supervisor cycle and are not delayed by the routine schedule.
- Routine monthly rebalance orders are disabled for the first 15 minutes after the official open.
- The pacing window begins 15 minutes after open and ends 30 minutes before close. On a normal session this is 09:45–15:30 Eastern. On a half-day the same offsets apply to that shorter official session.
- The available cumulative routine turnover grows linearly from zero at the beginning of the pacing window to the configured daily ceiling at its end. Example: with a 20% ceiling, only 10% of reference equity is cumulatively eligible halfway through the window.
- At most one routine order may be submitted every 10 minutes. The interval is persisted in the execution ledger so a process restart cannot reset it.
- Each routine order is capped at the smaller of the plan's remaining drift, current scheduled allowance, current total daily allowance, available settled cash or sellable position value, and 2% of the day's reference equity. This converts a 20% daily ceiling into at least ten possible slices when enough drift exists.
- Existing sell-before-buy priority remains. Confirmed and reserved turnover count against both the scheduled allowance and the full daily ceiling.
- Pending or ambiguously submitted orders block new routine risk until reconciliation succeeds. The executor does not catch up by submitting multiple slices after downtime.
- Unused allowance expires at session end. It is not borrowed from a future session and does not justify exceeding a later day's ceiling.

The pacing schedule controls migration speed. It is not a price-direction predictor and does not guarantee a better fill than immediate execution.

## Quote eligibility

Before a routine order, the executor requests the latest normalized quote for that symbol. A routine order is deferred when any of these conditions holds:

- no bid or ask is available;
- the quote is crossed, locked in a way the adapter cannot validate, nonfinite, or nonpositive;
- the exchange timestamp is older than 10 seconds during the continuous session;
- the adapter's receive clock is invalid or the provider/feed provenance is missing;
- relative spread, `(ask - bid) / midpoint`, exceeds 0.30%.

The initial 0.30% spread ceiling is a safety ceiling, not a profitability threshold. Before live deployment, recorded quote distributions for the actual target universe must be inspected. The ceiling may only be tightened from evidence or changed through an explicit configuration revision with tests; the runtime may not widen it automatically to force a fill.

Emergency exits continue through the broker order path even when the auxiliary quote adapter is unavailable. Their result records the missing quote evidence rather than presenting the fill as quote-validated.

## Data-source policy

### Primary live source: Alpaca Market Data

Use the official WebSocket stream for continuous quote/trade updates and REST for bounded recovery after disconnects. At startup, query or probe the actual account entitlement:

- use SIP only when the credential is entitled to SIP;
- otherwise use IEX and record `feed=iex` on every observation;
- never silently fall back from SIP to IEX while retaining a SIP label;
- if the symbol subscription limit cannot cover the current holdings and next planned candidates, prioritize held positions for risk visibility and mark uncovered planned entries ineligible.

The stream handler maintains a bounded in-memory latest-observation cache. Reconnect uses exponential backoff with jitter and resubscribes from the desired symbol set. A reconnect never turns an old cached quote into fresh evidence.

### Secondary research and backfill source: Massive

Add a provider adapter only after the Alpaca release is stable. Massive's MCP server may be configured for interactive research. Runtime data uses Massive's direct documented API and separate credentials. Delayed data is labeled delayed and cannot authorize a live entry. Corporate-action, delisted-symbol, and historical coverage are useful for reducing survivorship and adjustment errors in research.

### Tertiary fallback: Yahoo Finance

Keep Yahoo Finance only for completed daily-bar research/cache refresh under the existing coverage and exact-session checks. It has no authority for live quote eligibility or emergency risk decisions.

### Additional point-in-time research sources

- **SEC EDGAR APIs:** use the official submissions and XBRL Company Facts endpoints for filing metadata and reported fundamentals. Preserve accession number, filing/acceptance timestamp, period, form, units, and amendment status. A backtest may only see a fact after its public filing timestamp; later restatements must not overwrite the historical view.
- **FRED and ALFRED APIs:** use FRED for macro series discovery and ALFRED real-time vintages for backtests. Revised modern FRED values cannot be inserted into historical decisions because that creates revision lookahead.
- **Tiingo:** evaluate as a lower-cost secondary source for EOD history, stable identifiers for delisted/recycled tickers, fundamentals, and news. Its IEX real-time feed does not replace consolidated SIP coverage. Confirm plan entitlements and personal-use licensing before integration.
- **Alpha Vantage:** permit as an isolated research source for fundamentals, economic indicators, and timestamped news/sentiment. Treat its derived sentiment and technical indicators as vendor features to be independently validated, never as trade instructions or a substitute for raw point-in-time data.

Each new source must demonstrate a unique information benefit in a predeclared experiment. Adding a provider only for redundant copies of the same adjusted bars is not sufficient; redundancy belongs in a separate data-quality comparison with conflict handling and provenance.

### Providers not selected

- TradingView Advanced Charts is a charting/datafeed interface and does not include market data. It may visualize normalized data but is not a source.
- Databento is suitable for high-quality historical microstructure research, but full live US-equities pricing is not economical for the current account. Pay-as-you-go historical samples may be used in isolated research with a declared cost ceiling.
- Unverified community MCP servers are excluded from the live path because provenance, availability, and credential handling cannot be assumed.

## TimesFM research track

TimesFM-3 is evaluated as a forecasting model, not an LLM trading brain. The study is isolated from the live account and uses only point-in-time inputs available at each forecast timestamp.

Candidate inputs include market, sector, and stock returns; realized volatility; volume; relative spread; and broad regime variables with valid timestamps. Corporate-action adjustments and universe membership must be point-in-time. The experiment must not use later constituents, revised fundamentals, future-filled values, or a universe selected from surviving securities.

Evaluation uses anchored or rolling walk-forward splits with purging between training/context and evaluation windows. It compares TimesFM against:

1. no-change/random-walk forecasts;
2. simple linear or autoregressive baselines;
3. the existing momentum ranking without a forecast model;
4. a decision that makes no trade when expected edge is below modeled costs.

Reported metrics include forecast error, directional calibration, coverage if probabilistic intervals are available, turnover, spread/slippage assumptions, after-cost return, drawdown, and performance by market regime. Multiple-hypothesis choices are recorded before reading the holdout result.

A candidate can move from offline research to paper/shadow only if it beats the stated baselines on untouched walk-forward periods after costs without depending on one short regime. It then requires at least one full rebalance cycle in shadow with data freshness and operational-error reporting. Live promotion requires a new written decision and does not happen automatically. A negative result removes the model rather than changing the metric after the fact.

## State and observability

The execution ledger gains a versioned pacing section containing session date, official open/close, pacing start/end, reference equity, daily ceiling, cumulative scheduled allowance, confirmed/reserved turnover, last routine submission time, and last eligibility reason. Atomic replacement and the existing single-owner lock remain mandatory.

Status output distinguishes at least:

- `outside_pacing_window` with next eligible time;
- `pacing_wait` with scheduled allowance, used allowance, and next slice time;
- `quote_unavailable`, `quote_stale`, or `spread_too_wide` with provider/feed and timestamps;
- `pending_reconciliation`;
- `turnover_limit`;
- `waiting_cash`;
- submitted/accepted/rejected/ambiguous broker outcomes.

Logs and status never include credentials. Provider outages and forecast failures cannot crash risk maintenance.

## Failure and edge-case behavior

- **Restart during session:** reconstruct the session from the official calendar and persisted ledger; do not reset allowance or last-submit time.
- **Clock skew:** if local time, broker time, or quote timestamps cannot be reconciled within configured bounds, routine orders fail closed.
- **Market holiday or calendar outage:** no routine order. Risk maintenance continues through its existing conservative path.
- **Half-day:** use the official early close and the same opening/final offsets. If the resulting window is invalid, skip routine execution for that session.
- **WebSocket disconnect:** cached observations age normally; stale quotes defer routine entries. REST recovery is bounded and provenance-labeled.
- **Partial fill, replacement, or lost response:** reservations remain until existing reconciliation resolves them. Scheduled and daily room use the conservative reservation.
- **Position disappears or cash changes externally:** reconcile broker state before computing the next drift and slice.
- **PDT or broker restriction:** retain the stricter existing guard. Pacing never overrides a blocked order.
- **End of month/plan change mid-migration:** activate only a complete, validated plan. Recompute drift from current broker positions; never stack two plans' order queues.

## Verification and rollout

Offline tests must cover schedule interpolation, opening/final blackout, half-days, holidays, restart persistence, no catch-up bursts, per-slice cap, full daily cap, sell-before-buy priority, cash constraints, PDT rejection, quote freshness, crossed/locked quotes, spread boundaries, WebSocket reconnects, entitlement fallback labeling, symbol-limit behavior, partial fills, ambiguous broker responses, and emergency-exit independence.

Provider integration tests use recorded fixtures or mocks and forbid real order submission. A deterministic replay compares the old executor with the paced executor using the same target plans and synthetic fill assumptions; results report migration time and costs without calling either profitable.

Rollout sequence:

1. run the full offline suite with credentials removed or replaced by test values;
2. deploy in shadow mode and record eligibility decisions without orders for at least one complete normal session;
3. inspect actual feed entitlement, quote freshness, target-universe coverage, and spread distribution;
4. enable paper execution for at least one complete session, including restart and disconnect drills;
5. produce a review artifact with failures, order cadence, projected turnover, and unresolved gaps;
6. enable live execution only through the existing explicit live profile and confirmation, retaining the 20% daily ceiling and all exposure/PDT controls.

The release is successful when routine turnover no longer consumes the full daily allowance near the open, no order bypasses reconciliation or risk controls, every routine order has valid quote provenance, emergency maintenance remains prompt, and the system can explain why it is waiting. Profitability remains a separately measured outcome over a meaningful live period.
