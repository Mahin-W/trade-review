# Momentum/defensive production policy — 4 October 2026

`quant_policy.build_policy(prices, *, as_of, sectors=None, policy=None)` is a pure, deterministic portfolio-target function. It imports the existing frozen `strategy_lab.SignalEngine` and does not read credentials, contact a broker, place orders, read environment settings or save artifacts.

**This is a new engineering blend. Its performance has not been established by the earlier frozen strategy backtest.** The earlier momentum and defensive results apply to separate portfolios; they cannot be assigned to this blend, its sector constraints, or its volatility scaling. A goal of outperforming the S&P 500 is not evidence that this policy will do so.

## Default allocation and safeguards

The proposal combines 70% of `trend_momentum` targets and 30% of `defensive_low_vol` targets. Ridge and breakout do not contribute. Both underlying signals retain their original stock eligibility rules and SPY 200-session trend filter. The policy applies the following allocation controls:

1. Keep at most 40 names, using deterministic weight/symbol sorting.
2. Scale the risk-on proposal toward 80% gross stock allocation while capping each name at 5% and each sector at 25%. If the selected names cannot reach 80% within those caps, the remainder stays in cash.
3. Compute the standard deviation of the proposed portfolio's most recent 63 daily close-to-close returns, annualize by `sqrt(252)`, and scale weights down if necessary to target no more than 24% estimated annual volatility.

The volatility calculation uses the full portfolio return series, so cross-stock covariance is included. It uses 64 closing prices for 63 returns. The risk-on gross scaler can increase the original blend weights to reach 80%, but never beyond the name or sector limits and never with leverage. The volatility step only scales down. Estimated volatility is backward-looking and cannot guarantee future risk limits. Between-rebalance market moves can change actual portfolio weights.

Missing sector data receives a shared `UNKNOWN` sector, capped at 25% in aggregate. Common missing-value labels such as `Unknown`, `N/A`, and `unclassified` are grouped together. Real sector names are case-normalized so capitalization cannot bypass a concentration cap. With no sector map, total stock exposure is therefore at most 25%; this intentionally does not assume unknown stocks are diversified. Sector data still requires caller-side provenance and appropriate maintenance.

Optional `policy` overrides accept only known settings. Gross/name/sector/volatility limits cannot exceed the default ceilings; holding count cannot exceed 40 and coverage cannot fall below 90%. Blend weights must be finite, nonnegative and sum to one. The exact configuration is included in diagnostics and its fingerprint. Changing blend weights creates a new configuration requiring separate evaluation. The 80% policy-family identifier is `momentum_defensive_v2_80pct`.

## Input validation and caller responsibilities

The input is a long DataFrame with `date`, `symbol`, `open`, `close`, and `volume`; `high` and `low` are validated when provided. Relevant OHLCV values must be finite and positive, and provided highs/lows must bound open and close. Invalid symbol syntax, malformed dates and duplicate date/symbol keys raise `ValueError`.

All rows after `as_of` are excluded before symbol, price, universe and fingerprint calculations. The exact requested date must appear in the data and SPY calendar: the function never silently substitutes an earlier session. SPY needs 200 valid sessions. At the requested date, at least 90% of the historical stock universe supplied to the function must have valid OHLCV. A stock with fewer than 200 valid closing observations in the relevant session window is excluded by the underlying signal and identified in diagnostics. Every proposed holding must additionally have complete valid OHLCV throughout that 200-session history. No price or return is forward-filled or zero-filled.

The coverage denominator is the set of stock symbols observed at or before `as_of` in the supplied frame. An entirely omitted symbol, including all its history, cannot be discovered from that frame. The caller must independently reconcile its expected source universe. The SPY series supplies session alignment; an authoritative market calendar, completed-session timing and feed freshness remain caller responsibilities.

A valid SPY price at or below its 200-session mean returns an explicit all-cash `risk_off` proposal. Invalid mandatory data raises an exception instead of disguising a feed failure as cash. The function does not accept an existing-holdings ledger: the executor must independently reject missing/stale marks for actual holdings, reconcile positions/orders, and enforce cash and trading constraints. The caller also owns monthly rebalance timing and next-open execution if attempting to follow the original signal cadence.

## Output contract and verification

The JSON-ready result contains `schema_version: 1`, `policy_id: "momentum_defensive_v2_80pct"`, an ISO date `as_of`, a sorted symbol-to-weight `weights` mapping, `cash_weight`, and `diagnostics`. Diagnostics expose coverage, regime, sector exposure, missing-history exclusions, the exact settings, volatility before/after scaling, and SHA-256 fingerprints of the used data/sector/universe/settings and settings alone. No wall-clock timestamps are included, so repeated calls with equivalent inputs are deterministic. These fingerprints identify inputs; they do not authenticate market-data truth.

Eight offline tests cover future-price causality and fingerprints, row-order determinism, real portfolio-volatility scaling, gross/name/sector/holding limits, unknown-sector aliases, exact-date and coverage failures, missing relevant histories, valid risk-off behavior, invalid dates/symbols/weights and short histories. The test suite passed with:

```sh
.venv/bin/python -m unittest discover -s tests -p test_quant_policy.py
```

A read-only smoke check against the cached 2 October 2026 snapshot plus SPY completed successfully with approximately 99.897% valid latest-stock coverage. Without sector metadata, all proposed names shared the unknown-sector cap, leaving approximately 75% cash. This checks interface/data compatibility, not future performance. No new strategy backtest or remote deployment was performed as part of this module work, and the frozen strategy code/results were unchanged.
