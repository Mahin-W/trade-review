# Cash-Only Bearish Overlay Stage A Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and run a reproducible, broker-read-only comparison of two long-put overlays and two unleveraged inverse-ETF overlays against the existing quant-only strategy.

**Architecture:** Keep signals and accounting pure, isolate external downloads in a cache adapter, and compose overlays with the existing quant replay only in an offline runner. Option results use Alpaca historical bars from February 2024 onward and are reported separately from the longer underlying-only comparison when their supported windows differ.

**Tech Stack:** Python 3.11, pandas, NumPy, alpaca-py 0.43.5, pyarrow, unittest.

---

The project directory is not a Git repository. The commit steps required by the generic workflow are replaced with file-hash checkpoints in the run manifest; no commit success may be claimed.

### Task 1: Pure signal and contract rules

**Files:**
- Create: `bearish_overlay_policy.py`
- Create: `tests/test_bearish_overlay_policy.py`

- [x] **Step 1: Write failing timing, trigger, and premium-cap tests**

```python
def test_transition_signal_uses_completed_bar_and_fires_only_on_cross():
    close = pd.Series([101, 99], index=pd.to_datetime(['2026-01-02', '2026-01-05']))
    sma200 = pd.Series([100, 100], index=close.index)
    assert transition_signals(close, sma200).tolist() == [False, True]

def test_contract_at_or_below_two_percent_is_eligible_but_above_is_not():
    contracts = pd.DataFrame([
        {'symbol':'SPY260220P00500000','ask':.50,'multiplier':100,'dte':40,'delta':-.30},
        {'symbol':'SPY260220P00495000','ask':.51,'multiplier':100,'dte':40,'delta':-.30},
    ])
    chosen, rejected = select_put(contracts, equity=2500, underlying_close=510)
    assert chosen['symbol'] == 'SPY260220P00500000'
    assert rejected['SPY260220P00495000'] == 'premium_cap'
```

- [x] **Step 2: Run the focused tests and confirm they fail because the module does not exist**

Run: `.venv/bin/python -m unittest tests.test_bearish_overlay_policy -v`  
Expected: import failure for `bearish_overlay_policy`.

- [x] **Step 3: Implement pure validated rules**

Create functions with these exact public signatures: `trend_frame(spy: pd.DataFrame) -> pd.DataFrame`, `transition_signals(close: pd.Series, sma200: pd.Series) -> pd.Series`, `confirmed_risk_off_signals(close: pd.Series, sma20: pd.Series, sma50: pd.Series, sma200: pd.Series) -> pd.Series`, `select_put(contracts: pd.DataFrame, *, equity: float, underlying_close: float, max_premium_fraction: float = .02, min_dte: int = 30, max_dte: int = 60) -> tuple[dict | None, dict]`, and `option_exit(signal_active: bool, dte: int) -> bool`.

`select_put` must validate finite positive bid/ask, `bid <= ask`, multiplier exactly 100, 30-60 DTE, put symbols only, and debit `ask * 100` no greater than `equity * .02`. Prefer delta nearest -0.325 within [-.40, -.25]; without delta, prefer strike nearest 97% of the underlying close. Stable ties sort by symbol.

- [x] **Step 4: Add edge-case tests**

Cover crossed quotes, future timestamps, invalid multipliers, exact 2% equality, one cent above the ceiling, no eligible contract, deterministic ties, and exit at seven DTE.

- [x] **Step 5: Run focused tests**

Run: `.venv/bin/python -m unittest tests.test_bearish_overlay_policy -v`  
Expected: all tests pass with no network access.

### Task 2: Research-data normalization and immutable cache

**Files:**
- Create: `bearish_overlay_data.py`
- Create: `tests/test_bearish_overlay_data.py`

- [x] **Step 1: Write failing normalization tests**

Write concrete fixtures that assert duplicate `(timestamp, symbol)` rows raise `ValueError`, absent option sessions remain absent after normalization, two dated frames intersect to exactly their shared dates, and the cache manifest's recorded SHA-256 equals a fresh digest of the written parquet file.

- [x] **Step 2: Run tests and confirm the missing implementation failure**

Run: `.venv/bin/python -m unittest tests.test_bearish_overlay_data -v`  
Expected: import failure for `bearish_overlay_data`.

- [x] **Step 3: Implement normalized schemas and cache helpers**

Define `UNDERLYING_COLUMNS = ('date','symbol','open','high','low','close','volume')` and `OPTION_COLUMNS = ('timestamp','symbol','open','high','low','close','volume','trade_count','vwap')`. Provide `normalize_underlyings(frame)`, `normalize_option_bars(frame)`, `common_sessions(*frames, date_column='date')`, `atomic_write_parquet(frame, path)`, and `write_data_manifest(path, *, sources, files, limitations)` with the return types stated in the approved design.

Reject duplicate keys, invalid OHLC relationships, nonfinite values, and dates outside the requested window. Preserve missing rows. Write through a same-directory temporary file and return the SHA-256 of final bytes.

- [x] **Step 4: Implement an explicit Alpaca research adapter**

Add `AlpacaOptionResearchClient` using `OptionHistoricalDataClient.get_option_bars` and a read-only `TradingClient.get_option_contracts` path. Pagination must be bounded, every response must preserve the requested symbol set, and no method may submit orders. Store the feed label `indicative` or `opra` supplied by the caller.

- [x] **Step 5: Run data tests**

Run: `.venv/bin/python -m unittest tests.test_bearish_overlay_data -v`  
Expected: all tests pass; mocked clients show only GET/data methods.

### Task 3: Cash-only overlay replay

**Files:**
- Create: `bearish_overlay_replay.py`
- Create: `tests/test_bearish_overlay_replay.py`

- [x] **Step 1: Write failing accounting tests**

Create concrete miniature curves and event frames that assert: a debit larger than cash is rejected; quantity never exceeds one contract; the first execution date is later than the signal date; a missing exit produces `status='invalid'`; baseline metrics remain present when one candidate fails; and inverse-ETF cost never exceeds 2% of current equity.

- [x] **Step 2: Run tests and verify the missing implementation failure**

Run: `.venv/bin/python -m unittest tests.test_bearish_overlay_replay -v`  
Expected: import failure for `bearish_overlay_replay`.

- [x] **Step 3: Implement the replay state machine**

Use immutable event records and these public entry points:

```python
@dataclass(frozen=True)
class OverlayEvent:
    signal_date: str
    execution_date: str
    action: str
    symbol: str
    quantity: float
    price: float
    cash_after: float
    reason: str

```

Implement `replay_long_put(base_curve, spy, contracts, option_bars, *, candidate, initial_equity) -> ReplayResult`, `replay_inverse_etf(base_curve, spy, inverse, *, symbol, initial_equity, cost_bps) -> ReplayResult`, `extended_metrics(curve, spy, events) -> dict`, and `gate_candidate(candidate, baseline) -> dict`.

Entries use the next session, debit cash, and mark one contract only. Exits use an available later bar. A missing required exit invalidates the candidate. The inverse ETF sleeve uses 2% of equity from cash and applies costs on entry and exit.

- [x] **Step 4: Implement metrics and fixed gates**

Add Sortino, maximum drawdown, time under water, downside capture, trade count, win rate, median trade return, worst trade, premium spent, and skipped reasons. `gate_candidate` requires higher net total return, no worse drawdown, no worse Sharpe and Sortino, at least five completed trades, and no invariant failure.

- [x] **Step 5: Run replay tests**

Run: `.venv/bin/python -m unittest tests.test_bearish_overlay_replay -v`  
Expected: all tests pass and pure tests fail if any socket is opened.

### Task 4: Offline comparison runner and report

**Files:**
- Create: `bearish_overlay_comparison.py`
- Create: `tests/test_bearish_overlay_comparison.py`
- Modify: `README.md`

- [x] **Step 1: Write a failing end-to-end fixture test**

Create a small deterministic fixture with at least 210 SPY sessions, two risk-off episodes, matching inverse-ETF bars, and synthetic option bars. Assert that the runner writes `manifest.json`, `metrics.json`, `events/*.csv`, `curves/*.csv`, and `REPORT.md`, preserves the common window, and declares `live_order_authority: false`.

- [x] **Step 2: Run the integration test and confirm failure**

Run: `.venv/bin/python -m unittest tests.test_bearish_overlay_comparison -v`  
Expected: import failure for `bearish_overlay_comparison`.

- [x] **Step 3: Implement the CLI**

Support exact arguments:

```text
--prices PATH --spy PATH --options-dir PATH --feed indicative|opra
--sectors PATH --start YYYY-MM-DD --end YYYY-MM-DD
--initial-equity FLOAT --cost-bps FLOAT --output PATH
```

The runner must refuse to overwrite an existing output directory, reuse `quant_replay.build_schedule`, call `strategy_lab.simulate` for the quant baseline, run each candidate independently, hash every input and relevant source file, and render a report that distinguishes quote-backed, bar-assumption, inverse-only, failed, and insufficient-evidence results.

- [x] **Step 4: Document research-only usage**

Add a README section stating that Stage A has no order authority, options results are exploratory from February 2024 onward, and live enablement remains unavailable until a separate Stage B and Alpaca level-2 approval.

- [x] **Step 5: Run all new and existing quant tests**

Run: `.venv/bin/python -m unittest discover -s tests -p 'test_bearish_overlay*.py' -v`  
Expected: all new tests pass.

Run: `.venv/bin/python -m unittest discover -s tests -p 'test_quant*.py' -v`  
Expected: all existing quant tests pass.

### Task 5: Acquire data and run the real comparison

**Files:**
- Create outputs beneath: `research_results/bearish_overlay_2026-10-14/`
- Create: `docs/bearish-overlay-backtest-2026-10-14.md`

- [x] **Step 1: Refresh underlying inputs without overwriting prior evidence**

Download adjusted SPY, SH, QQQ, and PSQ bars into a new dated cache. Validate requested-versus-returned symbols, current session cutoff, and hashes.

- [x] **Step 2: Inventory accessible Alpaca option history**

Query expired SPY put contracts covering February 2024 through the evaluation end. Fetch historical daily bars for eligible 30-60 DTE candidates. Record API permission failures, absent contracts, feed type, pagination counts, and missing days exactly.

- [x] **Step 3: Run the immutable comparison**

Run the comparison once into a new output directory using the observed live-scale initial equity and both 5 bps and 20 bps equity-cost sensitivity where applicable. Do not alter thresholds after results are visible.

- [x] **Step 4: Verify artifacts and independently recompute headline metrics**

Read every generated file, recompute total return and maximum drawdown from saved curves, compare hashes, and verify that each verdict follows the predeclared gates.

- [x] **Step 5: Write the dated results document**

Report exact windows, strategy rules, data source/feed, costs, skipped trades, metrics, limitations, and the paper/no-deployment recommendation. Never combine differently supported windows into one ranking.

- [x] **Step 6: Run final regression and safety scans**

Run all quant and overlay tests, compile changed Python files, search Stage A files for broker mutation methods (`submit_order`, `close_position`, `cancel_order`, `exercise`), and confirm that any mentions occur only in explicit rejection tests or documentation.
