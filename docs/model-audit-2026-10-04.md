# Model, data, and legacy backtest audit — 2026-10-04

## Scope and conclusion

Reviewed `data.py`, `features.py`, `model.py`, `backtest.py`, existing data/model tests, and the local price/fundamental parquet schemas. Repaired nine reproducible correctness problems. These changes make the offline calculation more honest; they do **not** demonstrate a profitable strategy, reproduce live LLM decisions, or validate current live trading.

No broker calls, live orders, environment changes, service changes, cache refreshes, model training into production paths, or production backtest output writes were performed. Existing parquet files were read only. Test model/cache/CSV writes were redirected into temporary directories. `data.py` was reviewed but not changed.

## Reproduced defects and repairs

| Severity | Finding and pre-fix evidence | Repair and regression |
|---|---|---|
| High | `walk_forward` removed rows without known forward returns before constructing test dates/candidates. A 2,000-candidate synthetic test block became only 999 scored rows when 1,001 outcomes were unavailable. This uses future outcome availability to define the historical candidate universe. | Score all signal-date candidates; use only known outcomes for evaluation. Training remains labelled and purged. Test `test_walk_forward_scores_unknown_outcomes_without_future_universe_filter` verifies all 2,000 candidates are retained. |
| High | Per-symbol `shift(-1)` and `shift(-(H+1))` moved execution to later bars when a stock missed a session. Removing A's expected next-session bar still produced a nonmissing forward label. Peers could then be labelled over different windows. | Map every symbol to the same observed session calendar and look up its exact entry/exit opens. Missing expected fills stay unknown. Test `test_missing_symbol_session_cannot_shift_label_execution_window`. |
| High | The backtest skipped a selected basket if its matured exit price was missing. A later winning basket then produced a report without the unknown outcome. | Raise an explicit error for nonfinite/nonpositive fills once scheduled entry and exit dates exist. Unmatured tail signals remain unscored financially. Test `test_backtest_does_not_discard_matured_basket_with_missing_fill`. This fails closed rather than inventing a delisting return. |
| High | Annualization used `252/H` regardless of gaps between executable periods. Two +10% one-day positions roughly one year apart produced CAGR `26974702266.75853` as a decimal return. | Use first entry to final exit elapsed calendar time. The same fixture now produces CAGR `0.20952744755504948`. Risk ratios use average observation frequency and explicitly remain estimates from period endpoints. Test `test_backtest_annualization_includes_elapsed_gaps`. |
| Medium | Hit rate/profit factor used gross trade returns while portfolio returns included costs. A 5-bps gross gain with 5 bps per side costs was classified as a winner. | Both statistics now use signed trade returns minus the same two-sided cost. Test `test_backtest_hit_rate_accounts_for_costs`. |
| Medium | Sortino denominator was standard deviation of only negative returns. `[-0.1,-0.1,0.2,0.2]` returned NaN despite nonzero downside risk. | Use root mean square shortfall below zero across all observations. At 12 observations/year, the fixture returns `2.4494897427831783`. Test `test_sortino_uses_downside_deviation_over_all_observations`. |
| Medium | Infinite input returns propagated into performance calculations rather than failing validation. | Reject nonfinite returns/benchmark observations. Test `test_metrics_reject_nonfinite_returns`. |
| Medium | Duplicate `(symbol,date)` bars were accepted and could change rolling features, ranks, and forward windows. | Reject duplicates before feature engineering. Test `test_duplicate_price_keys_rejected_before_feature_engineering`. |
| Medium | A single-symbol frame caused pandas `groupby.apply` to return a DataFrame that could not be assigned to `f_beta60`. Reproduced `ValueError: Cannot set a DataFrame with multiple columns to the single column f_beta60`. | Assign rolling covariance/variance by each group's row indices. Test `test_market_relative_accepts_single_symbol` also checks beta is one against its own market proxy. |

The model metadata contract now includes `label_session_alignment: shared_calendar_v1`. Previously saved models without this field are rejected and require a deliberate retrain with corrected labels. No production model was overwritten. Schema version remains 2, with compatibility determined by the complete contract dictionary rather than version alone.

## Existing protections checked

- Final training excludes missing labels and preserves compatible saved models when dataset size/symbol floors fail; without a compatible fallback it raises rather than training on degraded data.
- Walk-forward splits are chronological, embargo `H+1` observed sessions, and require training exits before the first test date when execution metadata exists.
- Fundamental facts retain filing and reporting-period metadata in the supported schema. Complete annual flows share start/end; balance-sheet facts share the end. Filing-day values become available the following calendar day; revisions have their own filing lag.
- Existing tests cover original versus amended annual facts, contradictory facts, SEC retry/empty-result behavior, cache schema migration, price close cutoffs, stale rankings, partial cross-sections, and next-open benchmark alignment.
- Rankings exclude the current session before 16:00 New York time and reject sessions beyond the configured calendar-day age limit. Early-close sessions are handled conservatively by waiting until 16:00.

## Actual local data inspected

`data_cache/prices_daily.parquet` has 736,948 rows and 968 symbols, from 2023-06-28 through 2026-07-24. The final five session counts were 968, 968, 968, 968, and **2** for July 20–24. Therefore July 23 is the latest broad session in this snapshot. There were zero duplicate `(date,symbol)` keys, zero missing OHLC values, and zero nonpositive OHLC values in this file.

`data_cache/fundamentals.parquet` has 6,834 rows with only `symbol,filed,metric,value,fp`. It lacks the reporting-period/unit/form/tag/accession fields required by the existing supported PIT schema. The feature pipeline correctly ignores this incompatible cache. Analyses using these files should be described as stale, price-based research on the cached surviving universe, not a current October 4 forecast with verified fundamentals.

## Material limitations remaining

1. **Survivorship bias:** universe construction uses currently available symbols. No historical constituent or delisting-return database is supplied. Keeping candidates with missing future outcomes fixes one selection leak, but does not recover stocks absent from the source universe. Classification scores remain conditional on observable labels.
2. **Corporate actions and fundamental valuation:** `auto_adjust=True` prices are currently adjusted history. Annual EPS is not explicitly reconciled to the same historical split basis before dividing by adjusted close. Thus earnings yield is not independently verified as a fully point-in-time valuation ratio. Same-date filing lag alone does not solve that problem. Prefer price-only tests until raw prices, corporate actions, and as-reported per-share values can be reconciled.
3. **Observed versus exchange calendar:** label dates now align across stocks, but the shared calendar is inferred from observed rows. Entire-market missing sessions, erroneous dates, and unexpected exchange closures require an authoritative trading calendar and source validation.
4. **Daily-bar quality:** a timestamp at or after 16:00 is a conservative eligibility rule, not proof Yahoo finalized all bars. Cache freshness metadata records fetch time, and price cache hits are not keyed by the requested symbol list. Partial requests can reuse a different cached universe; no new cache scoping contract was implemented in this audit.
5. **Model persistence and age:** saved artifact writes are not an atomic multi-file generation transaction. Metadata does not currently record training cutoff, source snapshot hashes, training coverage, or model maximum age. A compatible old fallback may be retained. A future deployment should validate model provenance/freshness as well as price freshness.
6. **Legacy simulation scope:** ranks by model probability; does not replay factor/macro tilts, intraday LLM decisions, adaptive weighting, actual rebalance logic, trade vetoes, or broker fills. It cannot validate the live strategy. No claim of profitability follows from its metrics.
7. **Execution and risk realism:** adjusted open fills, fixed holding periods, equal weights, and constant costs omit spread/impact variation, liquidity participation, borrow fees/availability, taxes, financing, dividends as explicit cash flows, and intraperiod drawdowns. Shorts are not a full margin-account simulation. Sharpe is a zero-target return ratio without a risk-free series.
8. **Benchmark scope:** the legacy benchmark compounds only matching invested windows; gaps earn zero. This is explicitly labelled and differs from uninterrupted SPY buy-and-hold. Costs are charged twice the configured value. `config.py` calls that value round-trip while executable code treats it as per-side; this audit preserves the conservative executable behavior and exposes a cost note rather than silently halving costs.
9. **Statistical strength:** block-average AUC/accuracy and a single backtest lack uncertainty estimates, multiple-testing corrections, and regime robustness. The LightGBM/sklearn backend, fallback behavior, and tuned factor choices require independent validation. High predictive accuracy is not proof of net economic value.

## Verification

Ran each new defect regression before its corresponding fix: initially five assertions failed plus the single-symbol exception; subsequently the matured-fill and annualization regressions failed; then the cost-aware hit-rate regression failed. All passed after implementation.

Final command:

```sh
MPLCONFIGDIR=/tmp/model-audit-mpl .venv/bin/python -m unittest discover -s tests -p 'test_*model*.py' -q
```

Result: **39 tests passed**, comprising 30 existing data/model tests and 9 new hardening tests. The run emitted expected fallback/cache guard messages and sandbox-denied Arrow CPU-cache probes; no test failed. This is offline correctness evidence, not a profitability backtest or deployment verification.
