# TimesFM 2.5 versus current quant policy — retrospective comparison

## Decision

Keep `momentum_defensive_v2_80pct` as the funded strategy and keep TimesFM in shadow mode. TimesFM did not beat the current quant policy as a standalone strategy. A 10% TimesFM exposure overlay finished slightly ahead of quant alone, but it changed exposure only twice, so the 1.26 percentage-point advantage is not enough evidence to give it live order influence.

## Apples-to-apples protocol

- Period: 1 January 2025 through 2 October 2026, 439 common market sessions.
- Inputs: the frozen server stock cache and the separately downloaded adjusted Yahoo SPY series already stored in `research_results`.
- Timing: monthly signals use only data through a completed close; trades execute at the next session's open.
- Costs: every strategy was replayed at both 5 and 20 basis points per dollar traded.
- Quant: the current `momentum_defensive_v2_80pct` policy, with an 80% gross cap.
- TimesFM standalone: hold 80% SPY when the pinned TimesFM 2.5 model's 21-session forecast is greater than 0.20%; otherwise hold cash.
- Mixed strategy: keep quant weights when TimesFM is bullish and multiply them by 0.90 when it is not.
- Benchmark: 100% SPY buy-and-hold, charged the same entry cost.

## Results

Primary results use the more conservative 20 bp cost assumption.

| Strategy | Total return | CAGR | Volatility | Zero-rate Sharpe | Max drawdown | One-way turnover | Mean exposure |
|---|---:|---:|---:|---:|---:|---:|---:|
| TimesFM + quant, 10% overlay | **48.64%** | **25.55%** | 23.39% | 1.090 | -18.49% | 13.77x | 64.44% |
| Quant only | 47.38% | 24.94% | 23.67% | 1.059 | -19.55% | 13.91x | 65.24% |
| SPY buy-and-hold | 32.88% | 17.73% | 17.04% | 1.042 | -18.76% | 1.00x | 100.00% |
| TimesFM SPY 80% | 29.84% | 16.17% | 12.97% | **1.220** | **-11.04%** | 4.07x | 72.29% |
| SPY 80%, monthly | 25.78% | 14.07% | 13.54% | 1.040 | -15.20% | 0.89x | 80.11% |

At 5 bp costs, total returns were 51.75% for the mixed strategy, 50.49% for quant only, 33.08% for SPY buy-and-hold, 30.64% for standalone TimesFM, and 25.95% for monthly 80% SPY.

The mixed strategy improved total return over quant by 1.26 percentage points, CAGR by 0.61 points, and maximum drawdown by 1.06 points at 20 bp costs. Those differences came from only two TimesFM de-risking signals:

| Signal close | TimesFM 21-session forecast | Next 21-session SPY return | Result |
|---|---:|---:|---|
| 28 February 2025 | +0.064% | -5.889% | Helpful de-risking |
| 30 June 2025 | -0.103% | +2.937% | Harmful de-risking |

Across the 21 forecast windows with a complete realized horizon, the threshold signal was directionally correct 61.9% of the time. Always predicting a positive return was also correct 61.9% of the time, and forecast/realized-return correlation was only 0.089. That does not establish useful predictive skill.

## Interpretation

The quant portfolio produced the highest standalone return and beat SPY by 14.50 percentage points after 20 bp costs. Standalone TimesFM reduced volatility and drawdown, which gave it the highest reported Sharpe, but it lagged SPY buy-and-hold by 3.04 percentage points and lagged quant by 17.54 points.

The mixed result is interesting enough to keep collecting in shadow mode. It is too fragile to fund because the advantage rests on one net-successful pair of exposure changes. A future promotion should require a new untouched period, more regime changes, and evidence that the overlay improves results after production turnover limits and fills.

## Evidence and limits

The pinned TimesFM 2.5 package and checkpoint were run locally; no synthetic forecasts were substituted. All curves contain the same 439 dates, all reported values are finite, and every 20 bp result is no better than its 5 bp counterpart. Twenty-five focused forecast, release, and simulator tests passed.

The combined repository suite did not finish in the current test environment because a supervisor test entered a repeated `cycle_blocked` loop; it was stopped, so this report does not claim a full-suite pass. The backtest is retrospective rather than a fresh holdout, uses a current-survivor universe and current sector map, assumes adjusted fractional shares and zero cash yield, and omits taxes, market impact, PDT behavior, partial fills, stops, pacing, and the production turnover cap. No live setting or order authority was changed by this comparison.
