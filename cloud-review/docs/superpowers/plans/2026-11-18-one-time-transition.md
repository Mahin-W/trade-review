# One-time portfolio transition — proposal for owner review

**Status: planning only. No policy, schedule, permission, budget or order has been enabled by this document.** The owner selected preparation of a higher-turnover proposal, not activation. This is one concrete implementation proposal for the November 18, 2026 regular session in America/New_York. Its target is **as close to 80% invested as supported whole-share purchases permit, with a hard 80% maximum**. It cannot promise at least 80%, completion before noon, fills, positive returns or better performance than the existing holdings.

## Verified starting evidence and feasibility

The latest account figures used here are the saved production UI observation from **November 17, 21:48 Eastern**, in `.local/period-performance-live-dom.txt`: account equity $2,551.33, invested $895.94, cash $1,655.39, and 29 holdings. The separate read-only health receipt at `2026-11-18T02:48:22.170Z` recorded two existing broker orders and no active app order. These are dated observations, not fresh executable balances or proof of order identity. Refresh the account, protected quantities and official session before activation and again before every proposal/approval.

At those dated values:

- Current exposure is 35.1166%. An 80% account holds approximately $2,041.06 of investments.
- Buying without sales requires about $1,145.12 of additional exposure, or 44.8834% of equity. The current 20% daily turnover cap prevents that in one day.
- Selling all $895.94 and purchasing $2,041.06 consumes approximately $2,937.00, or **115.1166% gross turnover**. Sales and purchases both count. The proposed 120% cap provides about 4.88 percentage points of headroom at this snapshot; market moves, repeated partial tickets and other activity can exhaust it. No automatic increase is allowed.
- At the current 5% name cap, an entirely new 80% portfolio needs at least 16 names before whole-share rounding. That conflicts with three ideas per run and increases the number of individual approvals. This proposal temporarily raises the name/order cap to 10%, allowing a researched 8–12-name replacement set. It doubles permitted single-name concentration and therefore needs explicit review.

The app has no reliable legacy tax-lot provenance. A symbol can combine older shares with a recent Claude purchase. “Old stocks” must therefore mean a **dated inventory of existing holdings chosen for this transition**, not an invented classification. Capture an immutable inventory of symbols and maximum exit quantities before drafting; never add a newly purchased position to that exit inventory. Exclude every symbol with an existing protective or other open order, unavailable shares, unresolved account state or unsupported asset. The present engine blocks the entire protected symbol, even if some shares appear unreserved. This proposal does not remove or replace those protections. Consequently, replacing *every* old share is not achievable under this proposal when protected or ambiguous holdings remain.

## Exact proposed one-day policy

| Control | Current code | Proposed November 18 transition |
| --- | --- | --- |
| Effective interval | Base policy continuously | Account-bound, owner-activated, single date only; no orders before 09:45; hard expiry at the earlier of **12:00 Eastern** or official close minus 30 minutes |
| Gross exposure | Maximum 80% | **Keep maximum 80%**; target near 80%, never force a buy to cross it |
| Gross daily turnover | 20%, released gradually | **120%**, fully released at 09:45 for this reviewed transition only; deduct all already-consumed daily turnover |
| Per-order slice | 5% of conservative reference equity | **10%**; retain current conservative reference and exact-notional accounting |
| Per-name exposure | 5% of current equity | **10%**, including existing shares of the same name |
| Sector exposure | 25% | **Keep 25%**, with unknown holdings charged conservatively |
| Approval spacing | 11 minutes between approvals, preserving at least 10 minutes between submissions | **2 minutes between approvals**, preserving at least 1 minute between dispatches under the existing 60-second approval-to-dispatch bound |
| Discretionary orders in flight | One | **Keep one**; wait for terminal broker state and required protection/reconciliation before another |
| Pending reviews | Ten across account | **32 maximum** while this exact transition is active; normal cards remain subject to the base policy and cannot borrow the allowance |
| Review window / creation proof | 60 minutes / two-minute creation window | **Keep both**; never extend an existing card by retrying it |
| Quote checks | Quote no older than ten seconds; 1% spread; reviewed limit | **Keep all**; no market-order fallback or automatic repricing |
| Cash and borrowing | Cash/non-margin capacity, reserves and buffer | **Keep all**; no prospective-sale proceeds, credit, shorts or options |
| Entry protection | Whole-share buy plus individually reviewed exact GTC stop | **Keep all**; disclose non-atomic fill-to-stop gap and stop-market slippage |
| Authority | Exact signed-in owner approval for each saved trade | **Keep all**; a transition opt-in, notification tap, silence or Claude output cannot approve orders |

The earlier noon expiry is deliberate: it bounds the special regime to the requested morning transition. At expiry the base 20% pacing regime returns. If already-consumed turnover exceeds 20%, discretionary allowance stays zero for the rest of that date; it must not reset the spent ledger or offer a second allowance. Broker-held protective orders, reconciliation and obligations to protect already-filled approved buys continue after expiry. Expiry never cancels broker orders.

The 120% release removes the gradual-turnover brake for this one plan, and the 10% name cap increases concentration. These are material increases in permitted activity, not evidence that churning produces better returns.

## Research and card-generation plan

Retain the existing **09:00 Opus, 10:00 Sonnet and 11:00 Sonnet** tasks and their official-calendar checks. No extra model or per-minute research loop is proposed. The 09:00 task still has **zero trade proposals**. First executable candidates remain the **10:00 scheduled run**, subject to completion delays; 09:45 is only the engine's earliest permitted time, not a promise that cards already exist then.

Temporary, date/account/transition-bound limits:

| Slot | Searches / attempted source opens / supporting sources | Compact market calls | Context calls | Pending card creation attempts | Report words |
| --- | --- | --- | --- | --- | --- |
| 09:00 | 6 / 12 / 12 | 4, at most three symbols each | 2 | **0** | 700 |
| 10:00 | 2 / 3 / 3 | 1 | **7**: portfolio pass plus up to six batches of five exit symbols | **30** across the entire slot, including both attempts | 200 |
| 11:00 | 2 / 12 / 12 | **4**, at most three symbols each | **4**: portfolio pass plus up to three batches of five selected buy symbols | **12** across the entire slot, including both attempts | 700 |

All other slots retain normal limits. Both attempts share each slot's counters; retries do not create extra quota. Keep the current 30-minute lease. If the run cannot finish under that lease or the declared budgets, record failure/partial work honestly; do not extend it or spawn more model calls. These ceilings permit more work and can consume more Claude allowance. They are not token-cost guarantees.

At 09:00, research up to twelve eligible candidates and finish the public report before reading private holdings. Then record the proposed exit inventory, protected exclusions, current exposure, cash, target gap and a concise private transition sequence. A supported broad ETF may be considered if it fits the permitted universe, whole-share budget and sector cap; do not select one merely to consume cash. Do not invent technical indicators, expected returns or an original purchase thesis.

At 10:00, refresh the private portfolio and prepare exact exit cards for eligible inventory positions, in priority order. State an owner-directed portfolio replacement/allocation rationale honestly; do not fabricate adverse company evidence or sell solely because a displayed return is red. Use the existing private snapshot source only when its exit-review conditions are satisfied. Up to five selected-symbol contexts are supported by the current context API; generate those cards within that context's two-minute creation deadline. The combined 30-attempt quota accommodates the observed 29-position inventory without promising 29 executable sales. If all old symbols were eligible, that would be up to 29 separate sell approvals; protected symbols reduce the eligible count.

At 11:00, independently update the selected public evidence and quantitative data **before** accessing private cash/holdings. The current server cannot treat 09:00 access timestamps as fresh 11:00 source observations, and the prior report receipt is not a reusable full candidate bundle. Reopen only the selected sources within the bounded twelve-open budget; do not pretend to have reopened them or send private holdings to web search. After its public report, read current balances and *confirmed* sale results. Prepare at most twelve whole-share buy cards whose **combined** notional fits the same cash, exposure, name, sector and turnover budget. These are approval options, not promises that all will fill. Every proposed stop must be chosen and justified from actual evidence.

No buys assume unsettled or merely proposed sales are available. The fresh broker cash/non-margin response and current execution restrictions decide what can actually be spent. If sales are delayed, the proposed replacement set must shrink or remain incomplete. Keep the original stop protection on excluded holdings. If blocked symbols plus replacements prevent the desired allocation, report the remaining gap and blocker.

## Approval throughput and the morning deadline

With unchanged 11-minute approval spacing, 29 sales plus eight buys have a **396-minute spacing floor**, before research, review, fills or protection. They cannot finish in the morning.

Under the proposed two-minute approval spacing, the same 37 decisions have a **72-minute spacing floor**. With 29 sales and twelve buys, the floor is **80 minutes**. A clean illustrative sequence is sells from around 10:00 through 10:56 and twelve fresh buy approvals from around 11:00 through 11:22. This illustration assumes cards are already ready, each decision is promptly reviewed, all prior orders become terminal quickly, and protection succeeds. It is not a schedule guarantee. Source access, user availability, whole-share sizes, price moves, missing stops, partial fills or any unresolved order can push completion past noon. A card rejected by fresh checks requires a new reviewed proposal, not an automatic retry or bypass.

The concrete proposal makes a partial or complete eligible transition *possible* during the morning; it cannot make every old holding sell or guarantee 80% investment by a fixed time. Keeping the hard 80% ceiling and whole-share buys means a final figure below 80% is normal. Do not invent an acceptable lower bound or secretly exceed a cap to meet a percentage target.

## Implementation and review gates before any activation

1. Show the owner this exact proposal, including 120% turnover, 10% name/order caps, two-minute approval spacing, 32 pending cards, larger dated research budgets and noon expiry. Preparation of this document does not enable them.
2. Implement one central effective-policy resolver keyed by account, transition ID, immutable inventory hash, Eastern session date, activation and expiry. `LIVE_POLICY` alone is insufficient: `validateLiveSnapshot` and `draftingSummary` currently hardcode `.8`, `.05` and `.25`. Update draft budgets and final checks consistently. Server-side date/expiry checks must work even if scheduled cleanup never runs.
3. Bind context proofs, exact card hashes/receipts, approvals and final dispatch to the effective policy version and transition ID. On activation, pre-existing pending base-policy cards must be explicitly marked superseded or remain restricted to their original version; they never inherit higher limits. At noon, all unapproved transition cards expire/supersede. Reject any approval or dispatch crossing expiry. Never delete immutable records or treat an already-dispatched/unknown order as canceled.
4. Replace the fixed ten-pending SQL trigger with an atomic account-bound admission check that permits 32 only for the exact currently active transition and preserves ten otherwise. Guard simultaneous requests and expiry races. Do not globally loosen the trigger.
5. Apply the dated research budgets consistently across `research-runs.mjs`, MCP input schemas, source-coverage validation, stored report presentation and UI validators. Current coverage schemas cap eight opens/five sources, so prompt edits alone cannot implement the proposed twelve-source runs. Tool-schema changes can require Claude permission reconfirmation; verify final settings and saved prompt text before claiming morning readiness. Preserve source-access truth and public-before-private separation.
6. Test boundary races, spent-ledger carryover, source budgets, 32-card admission, simultaneous approvals, conservative reference equity, mixed/protected holdings, insufficient cash, failed or partial fills, missing protective stops, expired receipts, new buys excluded from exit inventory, policy rollback and noon expiry. Use isolated broker fixtures; never place a real trade as a test.
7. Verify fresh broker account/configuration, official November 18 calendar, saved Claude schedules/permissions and phone review access. If implementation or verification cannot finish before the session, leave the base policy active and state that the one-time transition is not ready. There is no silent or automatic activation.

## Source pointers

- `src/live-risk.mjs`: `LIVE_POLICY`, `livePacingAllowance`, `validateLiveSnapshot`.
- `src/live-trading.mjs`: daily pacing ledger, `draftingSummary`, fresh context, active-order claim and protection flow.
- `src/live-execution.mjs`: 60-second approval-to-dispatch deadline and final fresh validation.
- `src/context-proof.mjs`: policy-bound context, two-minute creation window, up to five selected symbols.
- `src/research-runs.mjs`: slot budgets, 30-minute lease, shared attempt counters and public/private stage rules.
- `src/research-mcp.mjs`, `src/research-store.mjs`, `src/market-data-mcp.mjs`, `src/trade-mcp.mjs`: schema/source limits and three-symbol market/five-symbol private-context limits.
- `migrations/0008_live_trading.sql`: atomic ten-pending-card admission.

No securities are selected, no order quantities or prices are authorized, and no profitability claim is made by this plan.
