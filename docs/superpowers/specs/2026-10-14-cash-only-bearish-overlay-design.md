# Cash-Only Bearish Overlay Design

**Date:** 2026-10-14  
**Status:** Approved; Stage A implemented and evaluated  
**Primary constraint:** The system must never borrow cash or shares.

## Objective

Evaluate whether a small bearish overlay can improve the existing quant portfolio's realized return and drawdown without stock shorting, margin borrowing, uncovered option positions, or LLM decisions. Stage A builds an evidence-producing backtest. Stage B may add a guarded execution path only if a candidate passes the predeclared evidence gates and the live Alpaca account obtains the required options approval.

This work does not promise profit or S&P 500 outperformance. A valid outcome is that every candidate fails and the production strategy remains quant-only.

## Current System and Verified Constraints

- The production policy is the deterministic, long-only `momentum_defensive_v2_80pct` policy in `quant_policy.py`.
- The production executor accepts US equities only, freezes monthly targets, writes durable reservations before submitting orders, and blocks short holdings.
- The legacy `wheel.py` path sells options outside the audited quant executor. It will remain disabled and will not be reused.
- The live account snapshot on 2026-10-14 reported approximately $2,728 of equity, no short market value, and `options_approved_level`, `options_trading_level`, and `options_buying_power` as unavailable.
- Stock shorts are excluded because they require borrowed shares.
- Short option legs, cash-secured puts, covered calls, and exercise-based strategies are excluded. Assignment or exercise must never be an intended outcome.
- The option premium at risk across all open option positions is capped at 2% of start-of-day account equity. At the observed account size this is about $55, so the correct decision will often be no trade.
- Alpaca requires options level 2 for purchasing calls and puts. Live option orders must remain blocked unless the account reports both an approved level and an active trading level of at least 2.
- Alpaca's historical option dataset begins in February 2024. Its free indicative feed contains modified quotes and delayed trades, so the options study has a short and imperfect evidence window. Results must be labeled exploratory rather than a robust market-cycle validation.
- Alpaca deprecated its legacy PDT fields in July 2026 after adopting the new intraday-margin framework. The implementation will not depend on removed PDT fields; it will still avoid routine same-day round trips and will track same-day exposure conservatively.

## Scope Decomposition

### Stage A: Research and backtest

Stage A is the immediate scope. It produces reproducible data, reports all attempted candidates, compares them with the current quant-only baseline over identical dates, and recommends either one candidate or no deployment.

### Stage B: Guarded broker execution

Stage B is a separate implementation plan. It is contingent on all of the following:

1. A candidate passes every Stage A evidence gate.
2. The user reviews the backtest results and explicitly approves that candidate for implementation.
3. Alpaca reports options approval and trading level 2 or higher for an option candidate.
4. Paper or shadow execution passes reconciliation and failure-injection tests.

No Stage A code can submit, replace, cancel, exercise, or close a broker order.

## Stage A Architecture

The research code will be independent of broker execution:

- `bearish_overlay_policy.py` contains pure signal, sizing, contract-selection, and exit rules. It accepts normalized data and returns dated intents without network or filesystem access.
- `bearish_overlay_data.py` downloads and caches underlying and option research data. It records feed, request window, retrieval time, missing observations, and content hashes. It never forward-fills unavailable option quotes.
- `bearish_overlay_replay.py` combines the existing quant schedule with each overlay, applies fills and costs, calculates metrics, and writes a manifest plus equity curves.
- `tests/test_bearish_overlay_policy.py`, `tests/test_bearish_overlay_data.py`, and `tests/test_bearish_overlay_replay.py` verify the research boundary and edge cases without broker access.

The existing `quant_policy.py` and production executor will not be modified during Stage A. The baseline schedule will be generated with the existing `quant_replay.py` functions so the comparison uses the same quant rules.

## Data and Evidence Boundary

### Underlying and inverse-ETF data

Use adjusted daily OHLCV bars for SPY, SH, QQQ, and PSQ. The requested and returned symbol sets, adjusted status, dates, and missing sessions must be validated. A candidate date is unavailable if its required bar is absent or invalid.

### Option data

Use Alpaca historical option contracts and historical quotes or bars from February 2024 onward. Record whether the feed is OPRA or indicative. Contract selection must use only information available at the selection timestamp.

Preferred fills use the contemporaneous ask for purchases and bid for sales. If historical bid/ask is unavailable, the candidate must be reported separately with an explicitly conservative bar-based assumption; it cannot be merged silently with quote-backed results. Missing observations remain missing. They are never zero-filled or forward-filled.

### Common comparison window

Every reported strategy, including the quant-only baseline, must use the exact intersection of sessions supported by its required data. The report must also show the full underlying-only window for the inverse-ETF comparator. Results from different windows cannot be ranked against one another as though they were apples-to-apples.

## Fixed Candidate Rules

All signals use completed daily bars and become tradable no earlier than the next regular session. The backtest must not optimize thresholds after seeing results.

### Candidate 1: SPY transition put

- Trigger when SPY closes below its 200-session simple moving average after having closed at or above it on the prior session.
- Select one SPY put with 30 to 60 calendar days to expiration.
- Prefer delta from -0.25 through -0.40 when contemporaneous Greeks are available. Otherwise select the nearest strike 3% below the underlying close without using future prices.
- Buy only if one contract's ask plus modeled fees is no more than 2% of that day's portfolio equity.
- Exit at the next valid bid when SPY closes back above its 200-session average or the contract reaches seven calendar days to expiration.
- If no eligible contract fits the premium cap, record a skipped trade with the exact reason.

### Candidate 2: Confirmed risk-off put

- Trigger when SPY is below its 200-session average and its 20-session average is below its 50-session average.
- Use the same contract, premium, and exit constraints as Candidate 1.
- Hold at most one long put. A new position cannot open while an earlier position is unresolved.
- Exit when either trend condition becomes false or seven calendar days remain to expiration.

### Candidate 3: Unleveraged inverse-ETF overlay

- Use SH for the SPY signal and PSQ as a separately reported Nasdaq-sensitive variant.
- Hold a long position worth at most 2% of portfolio equity while Candidate 2's confirmed risk-off condition is true.
- Enter on the next session's open and exit on the next session's open after the condition becomes false.
- Apply the same equity transaction-cost assumptions used by the existing quant replay.
- Never use leveraged inverse ETFs.

## Portfolio Accounting

- Start each replay with the live-scale reference capital recorded in the run manifest and also report normalized $10,000 results so contract granularity remains visible rather than hidden.
- The long-stock quant schedule remains capped at 80% gross weight.
- Option premium or inverse-ETF notional is funded from cash. It does not authorize additional stock exposure.
- Long-option value is marked using valid bid/ask data when available. The maximum loss is the paid debit plus fees.
- One option contract is the maximum, even if 2% of a larger normalized portfolio could buy more.
- Reject any simulated transaction that would make cash negative.
- Open and close costs, skipped fills, expired data, and rejected entries must appear in the event ledger.

## Metrics and Predeclared Decision Gates

Report for every candidate and baseline:

- total return and CAGR;
- annualized volatility, Sharpe ratio, and Sortino ratio;
- maximum drawdown and time under water;
- downside capture on negative SPY sessions;
- trade count, win rate, median trade return, worst trade, premium spent, and skipped-trade reasons;
- yearly and rolling-window results where the available history permits them;
- results at the observed live account size and normalized capital.

A candidate is eligible for further paper implementation only if, on the common comparison window:

1. Net total return exceeds the quant-only baseline after modeled spreads and fees.
2. Maximum drawdown is no worse than the quant-only baseline.
3. Sharpe and Sortino ratios are both no worse than the baseline.
4. It produces at least five completed trades; fewer trades are labeled insufficient evidence.
5. No accounting, missing-data, look-ahead, or negative-cash invariant fails.

If more than one candidate passes, rank passing candidates by net total return, then maximum drawdown, then Sortino ratio. If none passes, recommend quant-only and do not construct a live options executor.

Because the option history is short, passing these gates permits paper evaluation only. It does not establish expected profitability.

## Error Handling and Fail-Closed Behavior

- Reject malformed symbols, duplicate timestamps, nonfinite prices, crossed quotes, negative spreads, invalid expirations, and option multipliers other than 100.
- Reject a contract whose quote timestamp is later than the simulated decision time.
- Reject a put whose premium exceeds the 2% ceiling by any amount; never round the ceiling upward.
- Treat an unavailable exit quote as an unresolved position and stop that candidate's replay with an explicit error. Do not substitute intrinsic value before expiration.
- Permit intrinsic-value settlement only as a separately labeled diagnostic scenario. It cannot qualify a candidate for deployment because production must close before expiration.
- Cache downloads atomically and bind every output manifest to hashes of code, configuration, and source data.
- A failed candidate must not prevent the other candidates and baseline from producing diagnostics, but it cannot receive performance metrics that imply successful completion.

## Test Coverage

Tests will cover:

- completed-bar timing and absence of look-ahead;
- exact moving-average transition behavior;
- expiration-window and strike selection boundaries;
- 2% cap just below, equal to, and just above the threshold;
- one-contract granularity at the live account size;
- missing, stale, crossed, and future-dated quotes;
- no forward filling;
- cash reservation and negative-cash rejection;
- one-position limit and unresolved exits;
- candidate isolation when another replay fails;
- identical common-window construction;
- transaction-cost application on both entry and exit;
- deterministic output and manifest hashes;
- a network prohibition in pure policy and replay unit tests.

## Stage B Safety Contract

If a later Stage B is approved, its executor must use a new ledger and gateway rather than `wheel.py`. It must enforce:

- `QUANT_OPTIONS_MODE=off|shadow|paper|live`, defaulting to `off`;
- live-account mode agreement and the existing `ALPACA_LIVE_CONFIRM` control;
- options approval and trading level at least 2;
- long puts only, with buy-to-open and sell-to-close intents;
- no stock shorts, no short option quantity, no multi-leg orders, and no exercise request;
- aggregate paid premium no greater than 2% of frozen start-of-day equity;
- full debit covered by actual cash and non-marginable buying power;
- limit orders, current eligible quotes, write-ahead reservations, idempotent client order IDs, and restart reconciliation;
- no routine same-day round trip and a mandatory close attempt by seven days to expiration;
- fail-closed suspension plus a user-visible alert if an option cannot be closed or broker state becomes ambiguous.

Stage B must begin in shadow or paper mode. Live mode requires a separate result review and explicit approval after the account permission gate is satisfied.

## Deliverables

Stage A will produce:

1. Source and unit tests for the pure policies, data normalization, and replay.
2. A machine-readable run manifest containing configuration and hashes.
3. Per-strategy event ledgers and equity curves.
4. A concise Markdown report that states the common window, costs, data limitations, all failures, and the gate verdict.
5. A clear recommendation: one candidate for paper evaluation or quant-only.

## External References

- Alpaca options levels and supported strategies: <https://docs.alpaca.markets/us/docs/options-trading>
- Alpaca historical option data and feed limitations: <https://docs.alpaca.markets/us/docs/historical-option-data>
- Alpaca option-chain snapshots: <https://docs.alpaca.markets/us/reference/optionchain>
- Alpaca 2026 PDT-field deprecation: <https://docs.alpaca.markets/us/changelog/2026-06-03-pdt-f3c04da>
- FINRA 2026 intraday-margin change: <https://syndication.finra.org/content/understanding-new-intraday-margin-requirements>
