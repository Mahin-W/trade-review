# Quant investment mode — implementation and decisions

The `STRATEGY_MODE=quant` supervisor implements a deterministic weekly portfolio with a narrowly gated strong-signal daily refresh. It is an attempt to build a measurable long-term investment process. Positive returns, continuous growth, and beating the S&P 500 are objectives, not established capabilities. June 2027 is a reporting checkpoint unless a withdrawal requirement is separately specified.

## Why these choices

| Choice | Reason and tradeoff |
| --- | --- |
| Momentum plus defensive selection | Momentum was the strongest-return candidate in the earlier frozen comparison but suffered a very large drawdown. Defensive selection had smaller measured drawdowns. A fixed 70/30 blend is an engineering starting point, not an optimized or proven allocation. |
| No LLM in the order path | Rules can be replayed, inspected, and tested. The quant supervisor never calls the legacy nightly model, agent, macro-news trader, wheel, or research-ranking routines. Cached LLM picks are also excluded from quant stop selection. Research can be read separately without order authority. |
| Ridge and breakout remain challengers | Their earlier results did not justify adding complexity or funding every candidate. Their research implementations remain available; historical ranking alone is insufficient evidence of a durable edge. |
| Weekly targets plus strong daily refresh | The first executable cycle of each ISO week adopts the latest completed-session plan. Midweek, a plan changes only for a risk-regime switch or when an entrant is selected by both signal components, has at least a 0.70 confidence advantage over the displaced name, and changes at least 5% one-way target weight. This limits ordinary rank noise while allowing rare daily changes. |
| 5% per name, 25% per sector, 80% risk-on gross target, 40 names | Targets 80% stocks and 20% cash when feasible without borrowing. Unknown sectors share one 25% bucket. Market movements can cause drift between adjustments. |
| 24% estimated annual volatility ceiling | Scales down using the previous 63 portfolio returns, including covariance. Backward-looking volatility is not a loss limit and can underestimate abrupt market moves. |
| Cash when the trend filter or caps demand it | Avoids forcing exposure when the defined signal does not qualify. Cash earns zero in the research simulations. Holding cash may materially underperform SPY in rising markets. |
| Sell before buying, one intent per cycle | Keeps order accounting tractable. Accepted orders are not assumed filled. Cash comes from the fresh broker account; anticipated sale proceeds are never credited. |
| 20% daily strategy turnover ceiling; $10/1% equity tolerance | Prevents an entire portfolio migration in one burst and suppresses tiny adjustments. A rebalance can take several days and differ from the next-open research simulation. Emergency risk exits are outside this strategy turnover budget. Small accounts may leave intended positions unfilled. |
| Persistent pending-order reservations | Stops a process restart or lost HTTP response from repeating an uncertain order. Ambiguous submissions block automatic retry until reconciled. Stopped-out/reduced names are not automatically refilled during the active weekly plan; an accepted refresh resets that progress. |
| Explicit adoption of existing positions | A fresh strategy must not silently liquidate a legacy portfolio. Existing holdings block execution until adoption is deliberately configured after the proposed transition is reviewed. |
| Separate account risk ledgers | Quant paper and live accounts must not share high-water marks, day-trade history, pending orders or execution progress. Existing broker-native stops are reconciled from the broker, not copied from another account's files. |
| Fail closed on invalid data | Exact completed-session timing comes from the broker calendar, including half-days. At least 90% of the independently requested universe must have current valid bars; proposed names require complete relevant history. A bad feed blocks new strategy orders and preserves available existing protection. |

## Files and runtime

- `quant_policy.py`: pure target calculation and input fingerprints; detailed contract in `quant-policy-2026-10-04.md`.
- `quant_executor.py`: persistent weekly controller, strong-signal refresh gate, account ownership, order reconciliation and mode validation.
- `quant_service.py`: background daily-data worker, safety-gated risk maintenance, weekly executor and diagnostic reports. Price fetching cannot block the main risk loop, although synchronous broker calls can still be delayed by outages.
- `quant_performance.py`: scope-bound portfolio/SPY ledger and transactional CSV import. See `quant-performance-2026-10-04.md`.
- `main.py`: dispatches to quant before legacy boot/training/LLM routines. Its outer retry path uses the same quant mode/ownership gate.
- `market.py`: existing cash, broker restriction and stop gateway, with quant entry caps, account-isolated state and no cached research-pick influence.
- `data.py`: optional isolated cache directory plus requested-universe cache identity. Quant rejects invalid cached data, revokes its freshness stamp, and retries after a ten-minute backoff.

The service writes `data_cache/quant/latest_targets.json` and timestamped `status.json`. Execution uses `execution-paper.json` or `execution-live.json` and refuses another account's ledger. Shadow reports are diagnostic proposals, not simulated fills or a paper account. Shadow never invokes mutating maintenance, writes controller progress, or submits orders.

The adjusted daily-price downloader conservatively waits until 16:00 New York time even on half-days. Calendar checks recognize the earlier exchange close, so a half-day can temporarily report data unavailable until the downloader admits that bar. Signals are never filled at the same close used to calculate them.

## How to inspect and enable the mode

An offline preview requires no broker connection and cannot place orders:

```sh
.venv/bin/python quant_service.py \
  --prices research_results/server_prices_daily.parquet \
  --benchmark research_results/spy_daily.parquet \
  --sectors research_results/quant_sectors_snapshot.json \
  --as-of 2026-10-02 \
  --output research_results/quant_targets_2026_10_04.json
```

`config.py` defaults the new mode to `QUANT_MODE=shadow`. To select it in a running installation, set `STRATEGY_MODE=quant` in that installation's environment and restart its single supervisor. Strategy and quant settings are startup configuration. No installed `.env` was changed and no server was restarted in this implementation task.

For a separate paper account, configure `QUANT_MODE=paper`, `ALPACA_PAPER=1`, paper keys, and `DRY_RUN=0`. Paper execution refuses live endpoint settings. Never copy real-account caches or execution state into the paper account. For live execution, `QUANT_MODE=live` additionally requires the existing live endpoint/confirmation settings and `DRY_RUN=0`. This is real trading; the current research has not established a reliable advantage over SPY. The sample configuration does not enable it.

`QUANT_ADOPT_EXISTING_POSITIONS=0` is the default. Setting it to `1` means the controller can manage and sell existing long US equity holdings, including holdings absent from the new targets. It is a migration decision, not a harmless data toggle. Unsupported assets or shorts block this strategy. Do not delete a ledger to bypass an ambiguous-order block; reconcile broker orders and the saved reservation first.

## Honest performance tracking

Returns must use a stable inception anchor and comparable completed-session observations. Deposits cannot count as profits. The tracker adjusts for declared external flows using an explicitly documented end-of-period convention. It reports portfolio growth, SPY growth, excess return and drawdown; unverified subsequent flows suppress portfolio return claims.

Automatic statement ingestion is not implemented. Import verified daily broker/benchmark observations using the performance CLI. Until those are supplied, the service reports missing/unverified performance instead of inventing alpha or comparing an intraday account balance with yesterday's SPY close. A dividend-consistent, fixed benchmark convention is required; taxes are not modeled. Do not reset the inception file monthly to hide earlier losses.

## Limits and validation

Unit and integration tests use broker doubles and temporary state. They cover stale/future data, data-loss coverage, NaN values, partial fills, ambiguous submissions, account switches, weekly refreshes, strong and weak daily changes, legacy-ledger migration, half-days, cash/turnover caps, stopped-out names, shadow safety and performance accounting. Passing tests cannot eliminate market, broker, network or implementation risk.

The full exploratory replay of the new signal policy encountered genuine zero-volume historical bars and was invalidated rather than silently relaxing the data guard. A separate replay can omit those invalid rebalance dates while retaining existing shares; all skipped dates and reasons must remain visible. This is not a new untouched holdout. The research uses today's surviving universe/current sector taxonomy and omits the controller's turnover slicing, stops, broker constraints and taxes. Neither those results nor the earlier four-strategy comparison justify a claim of dependable SPY outperformance.

Local code is implemented; live deployment, actual paper fills and a monitored forward evaluation remain outstanding. Existing live positions and the remote service were not changed by this task.

Subsequent deployment: the standalone `quant_runner.py` observer now runs in a separate server installation with a GET-only broker transport. This is continuous shadow observation, not live activation or a filled paper portfolio. Its configuration and dependencies are separated from the legacy service; see `quant-shadow-deployment-2026-10-04.md` for the current operating record.

## Recorded verification and exploratory result

On 4 October 2026, the complete offline suite passed **320 tests**, compilation of the new/modified Python modules passed, and `pip check` found no broken requirements. Independent review verified fixes for cached LLM exit influence, account-state mixing, invalid-cache retries, requested-universe coverage, reconciliation error propagation and stale status reporting. Verification output is retained in `research_results/quant_verification_2026_10_04.txt`.

The separate **skip-invalid-rebalance** exploratory variant covered 439 sessions, 2 January 2025 through 2 October 2026:

| Simulated signal portfolio | Return at 5 bps per traded side | Maximum drawdown | Return at 20 bps |
| --- | ---: | ---: | ---: |
| Momentum/defensive overlay, two invalid rebalances omitted | 40.40% | -12.87% | 38.32% |
| SPY buy-and-hold | 33.08% | -18.76% | 32.88% |

The omitted signal dates were 31 December 2025 and 30 January 2026, both because EMA had zero-volume bars in the required history. Existing shares/cash were retained on those dates. Realized annualized volatility was 16.21%, illustrating that a 15% estimated target does not guarantee realized risk. The descriptive annual-excess confidence interval included zero. This result does not validate the exact production executor or establish a future advantage.

The reproducible manifest, monthly plans, failures, daily equity and qualifications are in `research_results/quant_exploratory_2026_10_04/`. The current offline target preview uses 40 names with approximately 52.98% stock exposure and 47.02% cash after caps, based on the 2 October data and the existing server's sector map. It is a proposal, not an executed portfolio.
