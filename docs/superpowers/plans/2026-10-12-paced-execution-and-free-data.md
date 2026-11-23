# Paced Execution and Free Market Data Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent the live quant executor from consuming its full turnover allowance near the open, require fresh free Alpaca quotes for routine orders, and add isolated free research-data/model evaluation interfaces without giving models broker access.

**Architecture:** A pure pacing module calculates time-dependent eligibility from official exchange sessions. A free Alpaca quote adapter obtains current IEX quotes and exposes normalized provenance; the executor uses it only for routine orders while risk maintenance stays independent. External free sources and TimesFM live in read-only research modules with no imports from the executor.

**Tech Stack:** Python 3.11, alpaca-py 0.43.5, unittest, requests, pandas, pyarrow, yfinance; optional free API credentials; optional official TimesFM checkpoint.

**Repository limitation:** This directory has no `.git` metadata. The plan's verification checkpoints will be recorded in files and test output; Git commits cannot be created here.

---

### Task 1: Pure pacing policy

**Files:**
- Create: `quant_pacing.py`
- Create: `tests/test_quant_pacing.py`

- [x] **Step 1: Write failing schedule tests**

Cover normal sessions, half-days, the first 15-minute blackout, the final 30-minute cutoff, linear cumulative allowance, 10-minute cadence, 2%-of-equity slices, and invalid session bounds. Tests call a pure `pacing_decision(now, opened, closed, reference_equity, turnover_limit, reserved, last_submission)` function and assert exact statuses and dollar allowances.

- [x] **Step 2: Verify the new test fails**

Run: `.venv/bin/python -m unittest tests.test_quant_pacing -v`

Expected: import failure because `quant_pacing.py` does not exist.

- [x] **Step 3: Implement the pure pacing module**

Create immutable `PacingDecision` data with `status`, `window_start`, `window_end`, `scheduled_limit`, `available`, `next_eligible_at`, and `slice_limit`. Validate aware timestamps and finite nonnegative amounts. Use a 15-minute opening offset, 30-minute closing offset, 10-minute cadence, and 2% equity slice ceiling.

- [x] **Step 4: Verify pacing tests pass**

Run: `.venv/bin/python -m unittest tests.test_quant_pacing -v`

Expected: all pacing tests pass.

### Task 2: Free Alpaca quote normalization

**Files:**
- Create: `quant_market_data.py`
- Create: `tests/test_quant_market_data.py`
- Modify: `quant_config.py`
- Modify: `.env.quant.example`

- [x] **Step 1: Write failing quote tests**

Use a fake `StockHistoricalDataClient` to cover valid IEX quotes, missing quotes, nonpositive/crossed/locked quotes, stale exchange timestamps, excessive spread, invalid receive clocks, and sanitized failure messages. Assert that every accepted quote reports `provider=alpaca`, `feed=iex`, symbol, bid, ask, midpoint, spread, exchange timestamp, and receive timestamp.

- [x] **Step 2: Verify quote tests fail**

Run: `.venv/bin/python -m unittest tests.test_quant_market_data -v`

Expected: import failure because `quant_market_data.py` does not exist.

- [x] **Step 3: Implement `AlpacaQuoteProvider`**

Use `StockHistoricalDataClient.get_stock_latest_quote(StockLatestQuoteRequest(..., feed=DataFeed.IEX))`. Permit only `iex` by default; accept `sip` only through an explicit environment value and never auto-upgrade or buy access. Validate quotes against a 10-second age ceiling and 0.30% relative-spread ceiling. Return structured rejection reasons without credentials or raw exception text.

- [x] **Step 4: Add validated free-data configuration**

Add `QUANT_ALPACA_DATA_FEED=iex`, `QUANT_QUOTE_MAX_AGE_SECONDS=10`, `QUANT_QUOTE_MAX_SPREAD_BPS=30`, `QUANT_PACING_OPEN_DELAY_MINUTES=15`, `QUANT_PACING_CLOSE_BUFFER_MINUTES=30`, `QUANT_PACING_MIN_INTERVAL_MINUTES=10`, and `QUANT_PACING_SLICE_EQUITY_FRACTION=0.02`. Reject unsupported feeds and unsafe numeric ranges at import.

- [x] **Step 5: Verify quote and configuration tests pass**

Run: `.venv/bin/python -m unittest tests.test_quant_market_data tests.test_strategy_profile -v`

Expected: all tests pass with sockets disabled.

### Task 3: Integrate pacing and quote gates into the executor

**Files:**
- Modify: `quant_executor.py`
- Modify: `quant_service.py`
- Modify: `tests/test_quant_executor.py`
- Modify: `tests/test_quant_service.py`

- [x] **Step 1: Add failing executor tests**

Cover `outside_pacing_window`, `pacing_wait`, cumulative allowance, persisted cadence across restart, no catch-up burst, 2% slice cap, quote unavailable/stale/wide statuses, quote provenance on submitted intent, pending reconciliation before pacing, sell-before-buy, next-day continuation, and shadow diagnostics without state mutation.

- [x] **Step 2: Run focused tests and confirm failures**

Run: `.venv/bin/python -m unittest tests.test_quant_executor tests.test_quant_service -v`

Expected: new assertions fail because pacing and quote gates are not connected.

- [x] **Step 3: Version and migrate the ledger safely**

Keep schema version 1 backward-compatible by adding optional daily keys `last_routine_submission`, `session_open`, and `session_close`. Validate them when present. Existing ledgers remain readable and acquire the fields only on the next successful save.

- [x] **Step 4: Apply schedule and slice limits before write-ahead reservation**

Select the current official session from `_calendar`, calculate pacing after drift and daily reservations, return structured wait statuses, and cap `amount` by both `available` and `slice_limit`. Store the last submission timestamp only after the gateway returns a confirmed order ID.

- [x] **Step 5: Apply quote eligibility immediately before routine reservation**

Inject a quote provider into `QuantExecutor`. Require a valid current quote for paper/live routine buys and sells. Preserve emergency risk behavior because `maintain_risk()` remains outside `QuantExecutor.step()`. Include normalized quote provenance in intent/status but never credentials.

- [x] **Step 6: Wire the provider through `make_executor`**

Construct one free Alpaca IEX quote provider per service and reuse its client. Tests inject fakes. If provider construction or a quote request fails, routine orders wait while risk maintenance continues.

- [x] **Step 7: Run focused tests**

Run: `.venv/bin/python -m unittest tests.test_quant_pacing tests.test_quant_market_data tests.test_quant_executor tests.test_quant_service -v`

Expected: all focused tests pass.

### Task 4: Free point-in-time research sources

**Files:**
- Create: `quant_research_data.py`
- Create: `tests/test_quant_research_data.py`
- Modify: `.env.quant.example`

- [x] **Step 1: Write failing adapter tests**

Mock HTTP responses for SEC submissions/company facts, FRED/ALFRED observations, Massive free REST, Tiingo free REST, and Alpha Vantage free REST. Assert timeouts, bounded retries, provider labels, observation timestamps, rate-limit errors, and absence of credentials from exceptions/artifacts.

- [x] **Step 2: Verify tests fail**

Run: `.venv/bin/python -m unittest tests.test_quant_research_data -v`

Expected: import failure because the adapter module does not exist.

- [x] **Step 3: Implement read-only adapters**

Use a common `ResearchResponse(provider, dataset, retrieved_at, records)` contract. SEC and FRED require no paid plan; optional Massive, Tiingo, and Alpha Vantage calls remain disabled when their keys are absent. Require HTTPS, connect/read timeouts, a descriptive user agent for SEC, bounded one-retry behavior, and atomic JSON artifact writes.

- [x] **Step 4: Add optional credential names to the example environment**

Document `FRED_API_KEY`, `MASSIVE_API_KEY`, `TIINGO_API_KEY`, and `ALPHA_VANTAGE_API_KEY` as optional free-tier credentials. Do not add secrets to the real `.env` and do not enable any paid feature.

- [x] **Step 5: Verify adapter tests pass**

Run: `.venv/bin/python -m unittest tests.test_quant_research_data -v`

Expected: all tests pass without network access.

### Task 5: Isolated TimesFM evaluation harness

**Files:**
- Create: `quant_forecast_eval.py`
- Create: `tests/test_quant_forecast_eval.py`
- Modify: `requirements-quant.txt`

- [x] **Step 1: Write failing leakage and baseline tests**

Build synthetic dated panels and assert chronological walk-forward splits, purge gaps, no future rows in model context, random-walk and linear baselines, transaction-cost subtraction, abstention below costs, deterministic metrics, and a provider interface that has no broker methods.

- [x] **Step 2: Verify tests fail**

Run: `.venv/bin/python -m unittest tests.test_quant_forecast_eval -v`

Expected: import failure because the evaluation module does not exist.

- [x] **Step 3: Implement the evaluation core**

Implement pure walk-forward construction, baseline forecasters, cost-aware signal scoring, drawdown/turnover metrics, and JSON output with data fingerprints. Define a `ForecastProvider.predict(context, horizon, covariates)` protocol. Keep broker/config/order imports out of the module.

- [x] **Step 4: Add an optional TimesFM provider boundary**

Load the official package/checkpoint only when the CLI receives `--provider timesfm` and the optional dependency is installed. Otherwise return a clear unavailable result. Do not add or download model weights during service startup, and do not add TimesFM to the live service requirements.

- [x] **Step 5: Verify forecast tests pass**

Run: `.venv/bin/python -m unittest tests.test_quant_forecast_eval -v`

Expected: all deterministic baseline and leakage tests pass; optional TimesFM test is skipped when its dependency/checkpoint is absent.

### Task 6: Release contents, full verification, and deployment evidence

**Files:**
- Modify: `service/build_quant_release.py`
- Modify: `tests/test_quant_release.py`
- Create: `docs/paced-execution-and-free-data-results-2026-10-12.md`

- [x] **Step 1: Add new runtime files to the release allowlist and test it**

Include `quant_pacing.py` and `quant_market_data.py`. Exclude research adapters and TimesFM evaluation from the live release. Update release tests to assert this separation.

- [x] **Step 2: Run the full offline test suite with sanitized configuration**

Run: `env -i PATH="$PATH" HOME="$HOME" TRADING_PROFILE=quant_shadow ALPACA_API_KEY=test ALPACA_SECRET_KEY=test .venv/bin/python -m unittest discover -s tests -v`

Expected: all tests pass and no test contacts a broker or data provider.

- [x] **Step 3: Build and inspect the secret-free release**

Run: `.venv/bin/python service/build_quant_release.py --output research_results/quant-paced-release-2026-10-12.tar.gz`

Expected: archive and SHA-256 manifest contain only allowlisted runtime files and no `.env`.

- [x] **Step 4: Deploy without changing paid services or risk ceilings**

Use the existing server deployment path and current live profile. Preserve `QUANT_RISK_ON_STOCK_TARGET=0.80`, the 20% daily turnover limit, PDT controls, and live confirmation. Set only free `QUANT_ALPACA_DATA_FEED=iex` unless the existing account is already verified to include SIP.

- [x] **Step 5: Verify remote state read-only before and after restart**

Confirm the service is active, the ledger remains readable, status reports a pacing or quote reason, and no duplicate order appears. Do not infer profitability from a successful deployment.

- [x] **Step 6: Record exact evidence and remaining limitations**

Write commands, test counts, release hashes, server service state, current feed label, and any unavailable optional free credentials to the results document. Never record keys, secrets, or account identifiers.
