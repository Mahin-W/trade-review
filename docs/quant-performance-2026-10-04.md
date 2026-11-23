# Persistent performance-accounting contract — 2026-10-04

`quant_performance.py` provides an offline ledger and accounting function. It does not place orders, call a broker, fetch prices, read credentials/configuration, or verify live account performance. It preserves the original observation rather than resetting performance at a new month. No real baseline has been created by this implementation.

## Integration API

```python
from quant_performance import append_observation

result = append_observation(
    ledger_path,
    date="2026-10-02",           # caller-verified completed valuation date
    equity=account_equity,        # full account equity, not cash or buying power
    benchmark_close=spy_value,   # same completed valuation basis every time
    net_external_flow=net_transfers_since_previous_observation,
    flow_verified=True,           # only after independently reconciling transfers
    account_scope="paper:stable-account-id",
)
```

The example is an API illustration, not a recorded account observation. Use distinct ledger paths and scopes for `shadow`, paper accounts, and live accounts. The scope should contain a stable account identity and mode, never API credentials. A scope change on an existing ledger raises an error. The function cannot detect an account change if the caller incorrectly reuses the same scope.

The function's defaults are `net_external_flow=0.0`, `flow_verified=False`, and `account_scope="shadow"`. **An omitted flow amount is not treated as verified zero.** The caller must verify the whole interval's external deposits and withdrawals, including transfers in/out of assets valued consistently. Trading proceeds, broker-account dividends, fees, financing, and investment P&L belong in account performance rather than being relabelled as deposits/withdrawals.

Date strings must exactly match ISO `YYYY-MM-DD`. They represent caller-verified completed valuation dates. The module does not infer an exchange calendar, whether a supplied daily mark is final, or the user's timezone. Intraday equity snapshots must not be passed as completed daily observations. Historical/shadow dates are supported without comparing them to the current wall clock.

The benchmark is a caller-provided closing series. To claim a comparison against SPY **total return**, integration must consistently supply a dividend-reinvestment/total-return series on the same valuation dates. Raw SPY closing prices measure price return. The ledger does not fetch dividends or infer the benchmark identity, and the caller must not silently change symbol, currency, adjustment basis, or total-return convention mid-ledger.

## Statement import and read-only summary

Prepare a CSV from independently reconciled completed account valuations and matching benchmark marks. Required columns, exactly:

```csv
date,equity,benchmark_close,net_external_flow,flow_verified
```

Each flow flag must explicitly say `true` or `false` (case insensitive). A blank flag, blank number, malformed date, NaN, or conflicting record fails import. Do not mark `true` simply because no transfer data was supplied. Each net flow covers the interval since the preceding valuation, including gaps.

```sh
.venv/bin/python quant_performance.py \
  --state /absolute/path/paper-account-performance.json \
  --account-scope paper:stable-account-id \
  --csv /absolute/path/reconciled-completed-observations.csv

.venv/bin/python quant_performance.py \
  --state /absolute/path/paper-account-performance.json \
  --account-scope paper:stable-account-id
```

The first command imports the **entire batch transactionally**: all input rows and consistency with existing history are checked before replacing the ledger once. A bad later row cannot leave an earlier row partially appended. Reimporting identical rows is harmless. JSON output includes `appended_count`. Errors exit with code 2 and a diagnostic on stderr; successful import/summary emits JSON on stdout.

Without `--csv`, the CLI only reads and validates the ledger. The public equivalent is `summarize(path, account_scope="shadow")`. When the file is absent, it returns `status="missing"`, zero observation counts, and None performance metrics; it creates neither a file nor a fabricated baseline. A scope mismatch or corrupt existing file raises an error rather than being presented as merely missing. `import_csv(path, csv_path, account_scope="shadow")` is also available to explicit offline integrations.

## Accounting

For each observation after the original anchor:

```text
portfolio_interval_return = (ending_equity - net_external_flow) / prior_equity - 1
benchmark_interval_return = ending_benchmark / prior_benchmark - 1
portfolio_growth = product(1 + each portfolio_interval_return)
benchmark_growth = product(1 + each benchmark_interval_return)
excess_return = portfolio_growth - benchmark_growth
```

Positive flows are deposits; negative flows are withdrawals. This assumes all interval net flows occur at the **end of the interval**. It is an approximation when flows occur during or at the start of the interval; it is not exact intraday time-weighted return, Modified Dietz, or money-weighted IRR. Accurate intraday TWR requires valuations around each actual cash flow.

The first record is an equity/benchmark anchor and has no measured return. An initial flow may be stored as `initial_anchor_flow`, but is informational and excluded from `total_net_external_flow`, which covers flows **since the anchor**. The first equity is not inferred to be all-time original deposits. Any performance or funding before that first observation remains unknown.

Drawdown uses the compounded growth of a dollar with a starting peak of one, not raw account equity. Thus a withdrawal alone does not produce an investment drawdown, and a deposit cannot hide one. Maximum drawdown is observed only at supplied valuation endpoints. Missing observations are not replaced by fabricated daily marks; a later observation is a cumulative interval whose verified flow must cover the entire gap. Calendar gaps are reported without pretending to know which days were trading sessions.

## Returned result

All returns/drawdowns are decimals. For example, `0.10` means +10%; excess `0.02` means two percentage points above the supplied benchmark, not risk-adjusted alpha.

| Field | Meaning |
|---|---|
| `status` | `anchor_only`, `valid`, or `unverified_flows`; read-only summary additionally returns `missing` for no ledger |
| `appended` | False for an identical repeated observation; otherwise True |
| `account_scope`, `start_date`, `end_date` | Bound identity and persistent observation window |
| `initial_equity`, `ending_equity` | Original observed equity and latest equity |
| `observation_count`, `return_periods` | Number of valuations and measured intervals |
| `total_net_external_flow` | Verified net external flows since anchor; None when any interval is unverified |
| `reported_net_external_flow` | Sum of entered flows, including unverified values; not a verification claim |
| `portfolio_total_return`, `benchmark_total_return` | Compounded observed-window returns |
| `excess_return` | Portfolio cumulative return minus benchmark cumulative return |
| `portfolio_growth_of_dollar`, `benchmark_growth_of_dollar` | Compounded wealth indices |
| `portfolio_max_drawdown`, `benchmark_max_drawdown` | Drawdowns of observed wealth indices |
| `coverage` | Verified/unverified interval counts/dates, calendar span, largest calendar gap, and observation limitations |
| `periods` | Explicit dated interval calculations; unverified portfolio returns are None |
| Assumption/scope fields | Cash-flow timing, valuation coverage, benchmark treatment, and endpoint-only drawdown limitations |

After a single anchor, return and drawdown metrics are None. If **any** subsequent interval's flows are unverified, all cumulative portfolio return, excess, portfolio wealth-index, portfolio drawdown, and verified flow-total fields remain None. The benchmark can still be computed from its supplied values and is explicitly separate. Later verified observations do not erase an earlier verification gap. This intentionally prevents an attractive but unsupported performance report.

## Persistence and failure behavior

- Ledger stores schema, scope, flow convention, and the complete observation history. Reports are recomputed from that history.
- Existing records are fully validated before append. Corrupt JSON, invalid stored values/order, or unsupported schema fails closed and never silently resets the anchor.
- Same-date identical observations are idempotent, including retries of older exact records. Conflicting same-date corrections and new out-of-order inserts are rejected. Correcting a bad historical entry requires a separately reviewed reconciliation/migration; this API has no silent revision route.
- Equity and benchmark must be finite and strictly positive; external flows must be finite; verification must be an actual boolean. Verified end-of-interval deposits that exceed final equity are rejected because the assumed return would be below -100% and require a different event/valuation treatment.
- Cooperating local writers are serialized with `fcntl.flock`; data is written to an fsynced temporary file and atomically replaced. The separate lock file is retained to preserve lock identity. This targets macOS/Linux. It is not distributed storage, a broker statement archive, or tamper-evident bookkeeping.

## Verification

Sixteen core accounting tests were written before the module existed, followed by six failing CLI/summary regressions before that interface was implemented. All **22 offline tests** pass:

```sh
.venv/bin/python -m unittest discover -s tests -p 'test_quant_performance.py' -v
```

Synthetic checks include deposit-only and withdrawal-only zero returns; no withdrawal-created drawdown; compounding across multiple months with deposits; first-anchor behavior; identical retry versus conflicting revision; missing-flow verification; mode/account isolation; invalid numbers/dates; corrupt ledgers; gaps; and incompatible cash-flow timing. In the multi-month fixture, +10% then -10% gives -1% compounded portfolio return while the benchmark returns +15.5%, so excess is -16.5 percentage points; net external deposits of 700 do not become investment gains. These are test fixtures, not measured bot results.

CLI tests additionally cover import followed by read-only summary, missing-ledger summary, explicit flow flags, scope mismatch, and preserving the entire prior file when a later CSV row contains invalid numbers or a conflicting historical revision.

The implementation does not establish long-term alpha, statistical significance, strategy viability, or that this account beats SPY. Those require correctly sourced observations over a meaningful period and independent evaluation of risk and uncertainty.
