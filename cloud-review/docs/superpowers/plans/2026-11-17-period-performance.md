# Selected-period portfolio performance

The user approved the existing seven stock buttons controlling both stock charts and account statistics, using trailing windows: 1H, 1D (last 24 hours), 1W (last seven days), 1M, 3M, 1Y and 5Y. Month/year subtraction preserves New York wall-clock time with month-end clamping. Show requested and actual observation dates.

## Research and scope

[Schwab](https://www.schwab.com/digital-platform/web) separates account value/net contributions from return. [Robinhood](https://robinhood.com/us/en/support/articles/strategies-charts/) supplies period views and distinct performance measures. [Apple Stocks](https://support.apple.com/en-by/guide/stocks/stc4cfc704df/mac) shares time ranges across symbols and supports point inspection. Implement the directly relevant features: selected-period dollar P&L, percentage return, an account-equity chart with pointer/touch/keyboard inspection, exact dates, freshness, and funding/coverage explanations. Preserve the current four-metric cash/invested/unrealized/lifetime header and the four main tabs.

[Alpaca history](https://docs.alpaca.markets/us/reference/getaccountportfoliohistory-1) reports actual account equity, including positions since sold. Do not reconstruct account performance by multiplying today's shares by historical prices. Official provider P&L/cashflow descriptions and examples are inconsistent; use independently checked equity observations and external-transfer activity. Do not label an unverified provider percentage time-weighted or cash-flow-adjusted. The $3,000 owner baseline remains a separate lifetime comparison.

## Data contract

Authenticated owner-only `GET /api/portfolio/history?range=1D`; exactly one supported range, no client symbols or destinations. Fixed-origin GET-only reads; no execution tools, order changes or new paid provider.

```js
{
  schemaVersion: 1, range, checkedAt, canExecute: false,
  provider: {name: 'Alpaca', currency: 'USD'},
  window: {start, end, timeZone: 'America/New_York', label},
  observed: {start, end, timeframe, baselineSource: 'minute_history' | 'available_history' | null, endSource: 'account_snapshot'},
  status: 'available' | 'partial' | 'unavailable', reason: null | code,
  points: [{timestamp, equity, source: 'history' | 'account_snapshot'}],
  performance: {
    startEquity, endEquity, equityChange, netExternalFlow, pnl,
    returnPercent, method: 'equity_change_less_verified_external_flows',
    returnMethod: 'simple_no_external_flows' | 'unavailable',
    flowsVerified, externalFlowCount
  },
  coverage: {history, transfers, baseline}, note
}
```

All monetary summary fields are decimal strings or null; percentages are finite numbers or null. Points are bounded actual observations, not interpolated account records. Dollar P&L is observed end equity minus observed start equity minus verified net external funding. Internal dividends/interest/fees remain investment outcomes. Percentage uses positive starting equity only when no external funding occurred; ambiguous funding or incomplete coverage leaves affected performance unavailable. Baselines before account history produce partial actual coverage, never invented years of results. Date-only transfers at observation boundaries require explicit uncertainty rather than guessed timing.

For 1M, 3M, 1Y and 5Y, use a validated baseline from the same daily equity series. Live provider checks found that an older minute valuation could contradict daily history, so do not combine those series for long-period performance. The daily baseline may precede the requested start by up to seven days or follow it when account history is shorter; report `available_history` with partial baseline coverage and exact observed dates. Short-range minute baselines remain bounded to two minutes before the requested start. A younger account's 1Y/5Y view contains only its available funded lifetime, not fabricated full-range history.

## Execution and verification

- [x] Add shared trailing-window helper and convert stock charts from latest-session windows, testing weekends, DST, month ends and leap years.
- [x] Add bounded account-history/transfer reader with meaningful financial and transport regression tests.
- [x] Add authenticated lazy route, exact-query/no-store/security tests and isolated native/hosted checks.
- [x] Add performance panel and interactive equity chart driven by existing controls. Separate caches from holdings so all-cash accounts work. Test stale-range, logout, offline, refresh and missing-data cases.
- [x] Validate live read-only provider results across all seven windows; verify desktop/phone layout and actual hosted owner workflow, then deploy the exact checked release. No live trade tests. See `VERIFICATION-2026-11-18.md`: 788 unit tests, four native checks, Worker `dd312d48-5c24-4eb2-9939-b45e294bcb50`.
