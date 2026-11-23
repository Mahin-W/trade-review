# Transition without timed approval delays

User approved removing pacing rejections on November 18 after DIS and TECH were rejected with PACING_WAIT.

Use zero minimum interval for the existing temporary transition, with a revised policy version so cached cards cannot silently inherit changed rules. Zero means no timed delay, including the former one-minute dispatch allowance. Preserve serialized submissions, fresh broker state, exact limits, cash-only rules, protection, exposure and turnover caps, and exact noon expiry. The unchanged base policy returns at noon.

1. Regress the selected zero interval, closely spaced sequential terminal-order submissions, correct research next-submission summary, and browser validation/display.
2. Centralize the effective spacing calculation and revise transition selection; update UI zero-interval handling.
3. Run targeted then full release verification and deploy the exact checked source.
4. Verify broker fills and protective orders read-only; prepare new DIS/TECH pending reviews with fresh data. Never rewrite rejection records or submit live transactions for the user.

## Owner follow-up, November 18

The owner rejected pacing as a blocker and requested only market/data and account safety blocks, more legacy exits, a shared Proposals inbox, and a clean Recent orders section. Remove timed spacing from the base policy too, with a new execution-policy version. Cash-only consent has its own unchanged credential-control version, so a timing revision cannot silently sign the owner out of cash-only protection or interrupt protective-stop maintenance. Keep the authorized 120% turnover transition through the fixed regular-session trading cutoff at15:30 Eastern, retain the original inventory and account binding, and carry all already-used turnover forward. Preserve hard cash, position, exposure, freshness, single-active-order, reconciliation and broker checks. This is a change in permitted activity, not a profitability claim. Move the manual ticket to Proposals; all active origins share that inbox. Holdings contains Recent orders.

## Freshness read recovery

D1 showed both new UPS and TXG approvals rejected with STALE_DATA before any dispatch marker. Before rejecting a first old snapshot, retry the complete coherent read and full validation up to three total attempts within the same individual approval lifetime. Never retry a POST, an uncertain submission, a price/spread/cash/policy blocker, or a dispatch marker. Keep the original ten-second data limits and final no-await deadline check. All-three-stale must send zero orders and release the reservation. Expired approval and policy/session boundaries remain absolute.

The first full-snapshot retry design failed the project's combined free-request budget test (68 combined calls). Superseded by a quote-only retry helper before expensive account/journal work. Read the quote response at most three times on STALEDATA, then validate one coherent account snapshot; never repeat an order POST. This retains the ten-second rule and the existing conservative combined50-request guard.
