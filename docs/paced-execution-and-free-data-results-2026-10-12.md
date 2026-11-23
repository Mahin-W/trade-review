# Paced execution and free-data implementation results — 2026-10-12

## Live outcome

The `quant_live` release was deployed to the existing Oracle service on 2026-10-12. The service restarted successfully and reported `turnover_limit` after completing its post-restart data refresh. One `main.py` service process was running, the execution ledger had no pending order, and deployed hashes for `quant_executor.py`, `quant_pacing.py`, and `quant_market_data.py` matched the local reviewed files.

At the final read-only check, today's execution ledger contained:

- reference equity: `$2,760.31`;
- reserved daily turnover: `$547.60`;
- configured daily limit shown by the service: `$552.062`;
- pending quant order: `false`;
- current status: `turnover_limit`.

Those figures describe the execution ledger, not profit, account return, or strategy alpha.

The active configuration reported:

- profile: `quant_live`;
- risk-on stock target: `0.80`;
- market-data feed: free Alpaca `iex`;
- one active service process.

A read-only SPY request through the deployed `AlpacaQuoteProvider` returned `eligible`, `feed=iex`, and passed the configured freshness and spread validation. No paid data plan was purchased or enabled.

## Implemented live controls

- Routine orders wait through the first 15 minutes of the official exchange session and stop 30 minutes before the official close, including half-days.
- The cumulative 20% daily turnover allowance grows linearly through that window.
- A routine order is limited to 2% of the day's reference equity and at most one accepted order every 10 minutes.
- Pacing timestamps persist in the execution ledger across restarts.
- Routine orders require a fresh free Alpaca IEX quote with positive bid/ask, a valid exchange timestamp no more than 10 seconds old, and relative spread no greater than 30 basis points.
- Quote timestamps use the actual response time, independent of the earlier supervisor-cycle timestamp.
- Pending or ambiguous broker orders continue to reconcile before any new routine order.
- Existing turnover, cash, buying-power, concentration, exposure, and PDT guards remain in force.
- Emergency risk maintenance remains outside routine pacing and continues while daily-price refreshes run.

The live quote is refreshed immediately before each routine order. The monthly signal continues to use completed daily bars rather than reacting to every intraday tick. This release does not maintain a full-universe WebSocket stream because free IEX subscriptions cannot cover the entire target universe and an on-demand quote is the relevant evidence at submission time.

## Free research sources

`quant_research_data.py` implements read-only, timeout-bounded adapters for:

- SEC EDGAR submissions and Company Facts;
- FRED/ALFRED observations when a free FRED key is supplied;
- Massive, Tiingo, and Alpha Vantage when optional free-tier keys are supplied.

The adapters label provider, dataset, and retrieval time; retry once; sanitize errors; and atomically write artifacts without storing API keys. They are excluded from the live release and have no broker/order interface.

## Forecast evaluation

`quant_forecast_eval.py` implements purged chronological walk-forward splits, random-walk and linear baselines, cost-aware abstention, MAE, turnover, after-cost return, drawdown, and data fingerprints. It has no broker imports or live-order authority.

TimesFM 2.5 is available through an optional lazy adapter and is not installed or loaded by the service. A separate local research environment now pins the official Google `v2.0.2` source commit and the exact Hugging Face checkpoint revision. The actual 925 MB checkpoint was run against the frozen SPY series; see `timesfm-2p5-implementation-2026-10-12.md` for the aligned benchmark and limits. TimesFM 3 self-hosted weights are excluded because Google's current license restricts them to non-commercial, non-production use; Google's authorized production path is a paid Cloud service and conflicts with the free-only requirement.

## Verification

- Focused pacing, market-data, and executor tests: 40 passed.
- Full local sanitized suite: 390 passed.
- Deployable server-side suite: 380 passed. Research-only tests/modules are deliberately excluded from the live package.
- Standalone secret-free shadow archive: 15 allowlisted files.
- Final archive SHA-256: `f4992e88a500ed4434604aa7ea15953f580619f55c37a591a213516b0fca2051`.
- Live file hash checks: matched local reviewed files.

## Limits

This deployment controls execution timing and validates free quotes. It does not demonstrate that the underlying momentum/defensive portfolio will profit or beat the S&P 500. The account has no completed comparable performance ledger, so no live excess-return figure can be attributed to the quant strategy yet. Optional free providers remain inactive until their credentials are supplied, and their rate limits may make them unsuitable for live execution.
