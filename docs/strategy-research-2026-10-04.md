# Frozen offline strategy research — 4 October 2026

Four candidates are implemented and tested for shadow research. **None has established a reliable live trading edge.** Momentum produced the highest historical return in this experiment, but with substantially greater volatility and drawdown than SPY. Its zero-risk-free-rate Sharpe was nearly identical to SPY's. Every candidate's exploratory confidence interval for average excess return includes zero. The stock universe is survivorship biased, which prevents interpreting these results as an unbiased investable backtest.

## Data and experimental separation

The initial local cache ended 23 July 2026. Before any strategy performance was computed, it was replaced by a read-only copy of the server cache: **743,342 observations, 975 stocks, 5 September 2023–2 October 2026**. Every stock has a final bar dated 2 October. A separately downloaded public Yahoo SPY series supplies the benchmark/session calendar. The repository downloader and SPY fetcher use `auto_adjust=True`; independent exchange-level reconciliation of this snapshot has not been performed.

The frozen protocol, source-code hash and exact input SHA-256 hashes are in [preregistered_protocol.json](../research_results/frozen_2026_10_04/preregistered_protocol.json). These records were saved before validation, and code, inputs and parameters remained unchanged through holdout.

| Period | Purpose |
|---|---|
| 5 September 2023–30 June 2024 | Indicator warm-up and initial ridge training history |
| 1 July–31 December 2024 | Validation, 128 sessions; all four candidates reported, no parameter tuning |
| 2 January 2025–2 October 2026 | Final chronological holdout, 439 sessions; evaluated once under both predefined cost scenarios |

This is a holdout for this particular experiment. It is not a claim that nobody has inspected these historical dates in earlier project work. The ridge model retrains causally during validation/holdout using only matured earlier labels; it is a rolling forecast experiment, not a single permanently fixed fit. No parameter optimization used either validation or holdout scores.

## Frozen strategies and execution

All four use completed daily closes, trade monthly at the next SPY session's open, hold only long positions, and use no leverage. Each selected stock gets a 5% target weight, with at most 20 positions; unused allocation stays in zero-yield cash. Weights can drift between rebalances. Eligibility requires a price of at least $5, a 20-session median adjusted dollar volume of at least $10 million, 200 consecutive valid closing prices, and price above its 200-session mean. Every candidate moves to cash at the monthly decision if SPY is not above its own 200-session mean.

| Candidate | Frozen signal |
|---|---|
| `trend_momentum` | Rank positive 126-to-21-session momentum; buy the highest 20 |
| `breakout` | Rank positive distance above the preceding 126-session highest close; buy up to 20 |
| `defensive_low_vol` | Buy the 20 eligible stocks with lowest 63-session daily-return volatility |
| `ridge_momentum` | Predict the following 21-open-to-open-session return from four centered cross-sectional ranks: 63-session return, 126-to-21 momentum, negative 21-session return, negative 63-session volatility; select highest positive predictions |

Ridge uses fixed regularization 100, a 252-session rolling training window, training snapshots spaced 21 sessions apart, at least 100 valid stock examples, and labels clipped to ±50%. A signal at index `t` has label `open[t+22]/open[t+1]-1`. Every training label ends at least five sessions before the prediction date. Predictor transforms are computed separately within each historical date. No current/future label is used to score that date.

The simulator explicitly carries cash and fractional adjusted shares, marks every held position daily, includes overnight gaps, and charges **5 basis points per dollar traded** in the base case and **20 basis points** in stress. These aggregate spread/slippage/fee assumptions are scenarios, not measured fills. Rebalancing solves for post-cost investment value so costs cannot create borrowing. Missing held marks or execution prices invalidate a run; they are never zero-filled. All runs here completed without that condition. SPY is bought once at the first evaluation open with the same transaction-cost scenario; cash earns exactly zero.

## Measured holdout results

All percentages below come from the saved daily equity curves. Returns are cumulative over the full holdout; CAGR annualizes using 252 sessions. Drawdown, volatility and Sharpe use the 5-bp base case. Sharpe assumes a zero risk-free rate.

| Strategy | Return, 5 bp | Return, 20 bp | CAGR | Max drawdown | Annual volatility | Sharpe | Total one-way turnover |
|---|---:|---:|---:|---:|---:|---:|---:|
| Trend + momentum | 99.24% | 93.91% | 48.54% | -37.89% | 48.32% | 1.061 | 18.05× |
| Breakout | 31.61% | 25.51% | 17.08% | -26.62% | 22.63% | 0.810 | 31.64× |
| Defensive low volatility | 12.13% | 8.98% | 6.79% | -8.72% | 9.55% | 0.736 | 18.99× |
| Rolling ridge | 47.38% | 40.78% | 24.94% | -38.49% | 40.75% | 0.750 | 30.52× |
| SPY buy and hold | 33.08% | 32.88% | 17.83% | -18.76% | 17.04% | 1.048 | 1.00× |
| Zero-yield cash | 0.00% | 0.00% | 0.00% | 0.00% | 0.00% | N/A | 0.00× |

Monthly trading did not guarantee low realized turnover: breakout and ridge traded over 30 times initial-equity-equivalent turnover, measured as the sum of daily traded notional divided by contemporaneous opening equity. Trend's high return came with nearly three times SPY volatility and twice its drawdown. Defensive stock selection reduced drawdown but materially lagged SPY. Breakout lagged SPY even at base costs. Ridge also delivered worse risk-adjusted performance than SPY.

Validation base returns were momentum **32.27%**, breakout **8.43%**, defensive **8.55%**, ridge **-3.75%**, and SPY **8.05%**. Reporting these weaker outcomes is important: the ML candidate did not show consistent superiority across the two periods.

An exploratory circular 21-session moving-block bootstrap of daily strategy-minus-SPY returns uses 5,000 samples and seed 20261004. The base-case 95% intervals for **annual arithmetic mean excess return**, in percentage points, are momentum **[-21.98, 85.85]**, breakout **[-29.72, 28.42]**, defensive **[-34.94, 13.16]**, and ridge **[-35.78, 56.92]**. These are not CAGR intervals. The saved file also reports wider four-comparison Bonferroni intervals. None establishes positive excess return. These descriptive intervals were added after the results; they are exploratory and cannot correct survivorship or nonstationarity.

## Evidence behind the candidates and model alternatives

The research literature motivates hypotheses rather than guarantees the exact stock implementation here. [Moskowitz, Ooi and Pedersen's time-series momentum research](https://www.aqr.com/Insights/Research/Journal-Article/Time-Series-Momentum) studies futures across asset classes, not this long-only stock portfolio. [Faber's published timing model](https://mebfaber.com/timing-model/) motivates a monthly moving-average risk filter. The 126-session breakout is a simple additional trend hypothesis, not a claimed replication of either paper.

[Frazzini and Pedersen's betting-against-beta research](https://www.aqr.com/Insights/Research/Journal-Article/Betting-Against-Beta) motivates examining defensive stocks. Its leveraged long/short beta factor differs materially from our unlevered long-only total-volatility sort. This implementation has no sector-neutral constraints because reliable historical sector membership was not supplied.

| Alternative | Verified source and practical assessment |
|---|---|
| LightGBM | The [official documentation](https://lightgbm.readthedocs.io/en/stable/Features.html) describes regression, classification, ranking and regularization. It is an appropriate nonlinear tabular challenger, but complexity does not prove trading alpha. This experiment intentionally establishes a small regularized baseline first; LightGBM was not trained or compared in this lab. |
| TimesFM 2.5 | The [Google Research repository](https://github.com/google-research/timesfm) states that weights through 2.5 remain Apache-2.0 and describes a 200M-parameter 2.5 model. Forecasting benchmark performance does not establish return predictability after costs. No TimesFM inference was run here. |
| TimesFM 3.0 | The same official repository explicitly restricts the 3.0 pretrained weights to non-commercial, non-production use. It is not a drop-in production replacement under that license. |
| Chronos-2 | The [Amazon model card](https://huggingface.co/amazon/chronos-2) lists Apache-2.0 licensing and multivariate/covariate forecasting. Financial-domain benefit and training-data overlap would need checking before a separate frozen study. No weights were downloaded and no performance claim is made. |

## Limits and promotion decision

The dataset contains today's surviving selected names, not historical investable membership and delisted securities. Corporate-action-adjusted prices also make absolute historical price/liquidity thresholds approximate, and adjusted-share accounting represents a reinvested price-series simulation rather than reconciled real orders/dividend cash flows. The test spans less than two holdout years, lacks a 2022-like bear market, has no sector constraints, does not model taxes, capacity, halts, partial fills or actual spread distributions, and treats cash as earning zero. Selection from four correlated candidates adds multiple-testing uncertainty. A 20-bp stress assumption is not protection against unmodeled extreme events.

**Promotion decision: all four may run in shadow; none is approved by this evidence for live capital.** Momentum and defensive low volatility offer distinct hypotheses worth observing. Ridge is a falsifiable ML challenger. Breakout remains a benchmark challenger with weak relative evidence. Calling any of them the “best strategy” would overstate this sample.

The next useful evidence is a point-in-time universe including delisting outcomes, a longer untouched history spanning different regimes, identical cost/execution comparison against the existing bot, and prospective paper tracking. Do not retune against this holdout and then call it unseen data.

## Reproduction and integration

```sh
.venv/bin/python -m unittest discover -s tests -p test_strategy_lab.py
.venv/bin/python strategy_lab.py
.venv/bin/python strategy_lab.py --run-holdout
.venv/bin/python research_results/analyze_results.py
```

The validation and holdout commands have already run. Existing attempt locks intentionally refuse reruns. Reproduction in a new directory must be explicitly labeled as replication, not a new holdout, using `--output research_results/replication_NAME`. Changing the code or input files invalidates the frozen manifest.

The pure integration API is `compute_targets(prices, strategy, as_of)` in [strategy_lab.py](../strategy_lab.py). It accepts the long daily-price schema with mandatory SPY bars and returns `{symbol: target_weight}`. The caller must supply only completed sessions and schedule monthly next-open actions if trying to replicate the research. The function does not connect to a broker, write model state, or place orders. It recomputes ridge causally from supplied history; insufficient history returns cash.

Nine offline tests verify next-open execution, daily marks, missing held/entry data rejection, transaction costs without leverage, long-only weight limits, causal target invariance, an actual ridge fit with future-price perturbation, training-label embargo and duplicate-key rejection. Exact metrics, daily curves and every monthly target are under [frozen_2026_10_04](../research_results/frozen_2026_10_04/).
