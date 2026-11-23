# Account summary update

User-requested scope: replace the top holdings summary with four metrics: available cash, invested market value, current-holdings unrealized dollar P&L, and total-account percentage change from the owner's exact USD 3,000 starting balance. Preserve the four tabs and position details.

The starting balance is deployment configuration (`PORTFOLIO_INITIAL_CAPITAL`), not a hardcoded current account value. The read-only broker response supplies a sanitized display-only account summary. Available cash is the nonnegative minimum of cash and non-marginable buying power, with unknown inputs left unavailable. It is not an executable trade budget; order reservations, the cash buffer and fresh execution checks still apply.

Account change is `(current equity - initial capital) / initial capital * 100`, with an exact-decimal dollar difference. It is a simple comparison to the owner's starting balance, not a deposit/withdrawal-adjusted return. Unrealized P&L remains the separate sum for all current open positions. Search and chart ranges do not alter account totals.

- [x] Add failing backend tests for available cash limits, unknown inputs, exact dollar difference, positive/negative/zero equity, and invalid/missing baseline. Implement the sanitized account summary without additional API calls.
- [x] Replace the four primary summary labels and values, add compact explanatory disclosure, and use four desktop columns/two phone columns. Retain authentication, stale-value marking and missing-data handling.
- [x] Test the display with account gains/losses that differ from open-holding P&L, missing summary, refresh, search/range independence and logout. Configure the user-supplied `3000.00` baseline.
- [x] Run the required exact release verification, deploy, and verify hosted private routes/assets and actual owner UI. Do not submit any live orders.
