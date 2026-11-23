# Backtest framework review and offline execution replay

Date: 2026-10-19  
Scope: local offline research only; no Oracle deployment, live configuration, credentials, or broker calls.

## Decision

Keep the current deterministic quant signal policy and add a small event-driven execution simulator around its frozen target schedules. Do not install NautilusTrader, HftBacktest, VectorBT, or TensorTrade in the funded bot environment now.

This is a fit decision, not a ranking of the projects in general:

| Project | Verified capability | Fit for this repository now | Decision |
|---|---|---|---|
| [NautilusTrader](https://github.com/nautechsystems/nautilus_trader) | Its official backtest documentation describes an event stream, portfolio, order execution, bar execution, fill models, and deterministic matching. It is LGPL-3.0. | It is the strongest architectural reference of the four, but its [maintained adapter list](https://github.com/nautechsystems/nautilus_trader/blob/develop/ADAPTERS.md) does not include Alpaca. Migrating this small daily strategy would add a large runtime and adapter boundary without producing better source data. | Borrow the explicit event/order-ledger ideas; do not install or migrate yet. Reconsider if research expands to intraday data or several venues. |
| [HftBacktest](https://github.com/nkaz001/hftbacktest) | Its README requires full order-book and trade-tick feeds and models feed/order latency and queue position. Its order-fill docs also say replay cannot model the trader's market impact. It is MIT licensed. | The bot has adjusted daily OHLCV, not exchange/local timestamps, trades, L2, or L3. Feeding bars into it would misrepresent what the framework models. | Do not install. It becomes relevant only after lawful, reliable tick/depth collection exists. |
| [VectorBT](https://github.com/polakowo/vectorbt) | Fast vectorized parameter sweeps and an `AlpacaData` data-acquisition class. The repository license is Apache-2.0 with the Commons Clause. | Data acquisition is not broker execution. The current bottleneck is fill accounting and auditability, not sweep speed. Broad sweeps would also raise overfitting risk on the already-inspected interval. | Do not install. Review the license before any commercial redistribution or paid service use. |
| [TensorTrade](https://github.com/tensortrade-org/tensortrade) | A composable reinforcement-learning training/evaluation framework. Its own README emphasizes commission sensitivity and walk-forward validation. | This project has no validated RL requirement, RL reward specification, or untouched training/evaluation dataset. Adding an agent would expand model risk without evidence of after-cost alpha. | Do not install. Keep the order path deterministic. |

The reel's Kalshi grade was internally inconsistent in the supplied review, and prediction markets are outside the approved Alpaca, long-only, cash-only scope. No Kalshi repository, market integration, or inferred grade was added.

## Implemented gap

`event_backtest.py` now replays a completed-close target on the next observed SPY session with:

- an explicit, deterministic sell-before-buy order sequence;
- separate slippage, commission, per-share fee, and minimum-commission inputs;
- cash-constrained sizing that cannot borrow or create short positions;
- fractional or whole-share sizing and minimum notional;
- a configurable fraction-of-daily-volume capacity limit with partial-fill and canceled-remainder records;
- fail-closed handling for missing execution price, close, volume, or held-position marks;
- a daily curve plus an event ledger showing requested, filled, and canceled quantities, fill price, fees, and cash after each event;
- metadata stating that daily OHLCV does not model NBBO, queues, latency, market-impact feedback, or an intraday path.

The existing frozen simulator and holdout artifacts were left unchanged. The new comparison is explicitly a retrospective execution-sensitivity replay, not a new strategy holdout.

## Measured replay

Inputs: the frozen local stock and SPY parquet snapshots; 2 January 2025 through 2 October 2026; current quant schedule; initial cash `$2,738.01`; fractional shares; 20 bps adverse price slippage each way; zero explicit commission; maximum 1% of reported daily volume per order; `$1` minimum notional.

Two scheduled rebalances were omitted and existing holdings retained because the policy rejected `EMA`'s zero-volume history. That treatment matches the repository's prior labeled skip-invalid exploratory variant.

| Metric | Legacy idealized model | Daily event model |
|---|---:|---:|
| Total return | 47.3823% | 47.4531% |
| CAGR | 24.9376% | 24.9720% |
| Annualized volatility | 23.6678% | 23.6977% |
| Zero-rate Sharpe | 1.0594 | 1.0595 |
| Maximum drawdown | -19.5493% | -19.5772% |
| Cumulative one-way turnover | 13.9100x | 13.9219x |
| Mean exposure | 65.2427% | 65.3160% |

The event replay ended at `$4,037.28`, logged 999 order events, and attributed `$88.41` to modeled slippage. No volume cap bound at this small account size, so it logged zero partial fills. The event model's return was 0.071 percentage point higher than the legacy model because they solve sizing and trading costs differently; that small sign is not evidence of superior performance or alpha.

## Evidence and limits

The checked-in 18-row AAPL/MSFT/SPY fixture is an exact extract of the local adjusted daily snapshots for 1-8 April 2025. Its manifest records both source hashes and the fixture hash. Tests verify next-session causality, order sequence, volume-capped partial fills, nonnegative cash, whole-share/minimum-order behavior, missing-volume failure, cost decomposition, deterministic repeatability, and fixture integrity.

The replay is still affected by current-survivor universe bias, current sector taxonomy, an already-inspected period, adjusted daily bars, zero cash yield, and missing taxes, opening-auction mechanics, spreads, quotes, broker rejections, live pacing, stops, and actual fill reconciliation. It does not establish expected future returns, daily profitability, or S&P 500 outperformance.

Artifacts:

- `research_results/event_backtest_2026-10-19/manifest.json`
- `research_results/event_backtest_2026-10-19/metrics.json`
- `research_results/event_backtest_2026-10-19/event_curve.csv`
- `research_results/event_backtest_2026-10-19/event_ledger.csv`
- `research_results/event_backtest_2026-10-19/monthly_plans.json`
