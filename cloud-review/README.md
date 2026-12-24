# Trade Review

Claude researches and prepares proposals. Only the owner’s explicit review of an exact saved trade can request a live Alpaca limit order after fresh broker and risk checks. Silence, a notification tap, a scheduled task and a refresh never approve a trade.

## Verified live state

**Current operational release — December 2, 2026, the day change is measured from the previous close:** Worker `a0ef6d4d-1ffb-4307-bfe4-367b240d91a3` is deployed after **1011 unit tests, four isolated native runtime checks and the release gate**.

Alpaca measures `change_today` and `unrealized_intraday_pl` from `lastday_price`, confirmed against the live account — `(current − lastday) × qty` exactly on all four positions — so **every holding figure was already relative to yesterday's close.** The account equity curve was not: the 1D window started at this session's open, so the hero change and Holdings' Period P&L disagreed with the holdings beside them, and an overnight gap vanished from the account figure entirely.

- **1D now runs from the previous regular close** to the cutoff, labelled "Since the previous close". While a session is open that is the **last completed** close; once it has ended the cutoff *is* that close, so the baseline becomes the one before it. The window-guard bound moves from one day to five, because a Monday reads back to Friday and a holiday weekend stretches further. An empty window at the opening instant stays legal, since the same helper still serves the stock chart from this session's open.
- **The baseline is the exact close observation**, found by the same boundary read every other range uses, so `baselineSource` is `minute_history` rather than a session-open special case. A completed minute bar is labelled at its interval end, so the 15:59 observation reads as 16:00 and the period is open at that left edge.
- The 1D chart now shows the overnight gap as a session break rather than omitting it.

**Caught by the isolated runtime smoke, not by the unit tests:** the first version used `previousCloseMs` unconditionally, which while a session is open is the close *before* last — so an open Tuesday measured from Friday and skipped Monday entirely. The unit fixtures had that wrong date baked into their expectations. The smoke suite is the reason it did not ship.

**One uncovered path:** a first session with no earlier close falls back to the session open, keeps the "This session" label and says so in its notes. The portfolio-history fixture's calendar override would not reproduce that case, and the test was removed rather than left failing.

**Pending deploy — a holding can actually be sold:** **1099 unit tests**.

A fully covered holding reports `qty_available: 0`, so `NO_AVAILABLE_SHARES` set `canPrepareSell: false` and the Sell button was **disabled with no reason given**, on the one screen where the owner decides what to sell. The shares were never gone — the owner's own stop reserved them, and one tap released them. A dead control that states no reason and offers no way forward is indistinguishable from a broken app, and that is what "I can't sell my stocks" turned out to be: not a refusal anywhere in the review gate, just a greyed-out button.

The holding now says what is holding the shares, at what price, and offers the cancellation inline, reusing the existing owner-bound `cancellableProtection` control rather than adding a second way to cancel a live order. It is offered **only when the reservation is the sole blocker** — any other blocker means freeing the shares just moves the dead end one tap along — and never on a holding the desk reports as sellable, since dropping a live stop to fix a problem that is not there would remove cover for nothing. The note also says whether a replacement stop will be armed, which depends on the protection flag above, and that cancelling sells nothing and is not confirmed until the broker says so.

**Deployed — the account runs unhedged, by the owner's decision:** **1103 unit tests** and the four native runtime checks pass locally.

A protective stop is a standing sell order, so Alpaca reserves the shares it covers and reports them as `qty_available: 0`. On a fully covered holding that leaves **nothing available to sell** — IAU, PG, XOM and VZ were all in that state, and a sell card for any of them would have died at approval on `INSUFFICIENT_SHARES` however good the reasoning behind it. Stops that lock the book conflict with rotating it, and the owner chose to stop hedging rather than keep a book it could not trade.

`AUTOMATIC_PROTECTION_ENABLED="false"` relaxes exactly three things and nothing else: the stop a buy must carry, the coverage gate on buys, and the arming of new stops. **Nothing then limits a gap down.** That is the owner's risk decision, taken with the tradeoff stated.

- **It is a policy flag, not a deletion**, so the mandate is one deploy setting away rather than a code revert — and it is read as `!== 'false'`, so a missing, empty or misspelt value keeps protection on. A flag that disables a money safeguard on a typo is not a safeguard; seven values are tested for that.
- **Removing the coverage gate is not optional, it is the point.** Cancelling a stop makes `covered !== bought`, which increments `unresolvedProtection` and pins `protectionReady` false. While a mandate is in force that is correct. With no mandate every holding reads as a gap, so the gate would refuse *every buy for ever on every symbol* — [the nine-day NEE deadlock](#a-broker-moved-stop-blocked-every-buy-for-nine-days), permanent and account-wide. This was the trap in the request as asked for, and it was put to the owner before anything was built.
- **The policy version changes with the flag.** An approval records the version it was reviewed under and `POLICY_CHANGED` refuses to execute it under another, so flipping the flag retires every card reviewed under the mandate instead of silently re-reading it under looser rules.
- **A stop that is supplied anyway is still checked in full.** Unhedged is a risk choice; a stop sitting at or above the bid is a broken order that sells the instant it lands.
- **Reconciliation, retirement and the health observation keep running.** Only *arming* stops is gated. The stops the owner still holds stay live until cancelled, and the desk reads their state — and the coverage health signal — from that same loop. Stopping the whole loop would leave live stops unmonitored, which is worse than either hedged or unhedged. A test cancels a live stop at the broker and fails if the journal does not notice.
- **One gate was removed for being untestable.** The post-fill hook was also gated, but the coordinator's claim gate already refuses to arm anything, so no planted regression could detect the second check. A guard that cannot be observed is one a later reader will trust wrongly.

The client had to move too, or the capability would have inverted into a worse bug: `approvedProtectionTerms` demanded valid stop terms on every buy, so an unprotected buy card would have rendered with a **permanently blocked approve button** while the server was willing to accept it — the same [contract drift](#a-broker-moved-stop-blocked-every-buy-for-nine-days) that hid the cancel control for nine days, aimed at the approve button instead. An unprotected buy now says plainly that nothing will limit the loss and that no stop will be placed.

**One client mirror was missed, and it shipped.** The paragraph above was written as though moving `approvedProtectionTerms` finished the job. It did not. The browser keeps a **second**, independent copy of the buy gate — it reads `trading.protectionReady` and greys Approve itself, so the owner is told why instead of pressing a button into a server refusal. That mirror was never gated, and `status()` did not publish whether the mandate was armed, so the client had no way to know. The result was the drift turned inside out: the server would send the buy and the browser refused to offer it, with the on-screen reason still promising the block *"clears on its own once the stop is live"* — and nothing arms a stop any more, so it could never clear. Cancelling a stop to free shares for selling was enough to trigger it. The fix is to ship the regime with the reading: `status()` now returns `protectionRequired`, beside `protectionReady`, and both the approve gate and the Status banner require it. Coverage is still reported honestly — the flag says the gate is not armed, it does not claim the holdings are covered. Four planted regressions hold the pair: dropping either gate, inverting it, or having the server always claim a mandate.

The general lesson, twice over now: **a client-side mirror of a server rule is a second implementation of that rule**, and relaxing the rule in one place silently breaks the other. Grepping for the gate's *name* found the server sites; it did not find the browser's paraphrase of it in prose.

**Two honest gaps.** The native runtime smoke builds its own bindings and does not set the flag, so it still exercises the *hedged* path; unhedged behaviour is covered by unit tests and planted regressions only — which is why the missed client mirror above reached the owner's screen rather than a test. And the stops already live are not cancelled by this change — they stay reserved, and therefore unsellable, until the owner cancels each from its holding.

## Dashboard restyle (2026-12-23)

Display only; trading logic is unchanged. Surfaces are neutral and colour now means state: green on/OK/gain, grey idle, amber needs attention, red error/blocked/loss. A status strip in the top bar shows market, order availability, shorting and monitor health from data the page already loads. The Monitor pill reads “Checking…” until a current reading arrives and warns only for a late scheduled run or a real failure; unhedged-long protection records and old `UNVERIFIED` request failures stay on the Status tab. Any new health component or code added in `src/watchdog.mjs` must also be named in `public/app.js`, (a test enforces this). A name the page does not know renders as one generic “Unrecognised check” row and keeps the rest of the panel. API responses carry `X-App-Version`, and an open page reloads itself after a deploy once nothing typed would be lost; before this, the Refresh button refetched data only, so a Home Screen app kept running old code and showed “Health status unavailable” after `pair_bars` was added. Every control is a bordered button with hover, pressed, focus, disabled and busy states; cancelling a stop or turning shorting off is red, and approving a real order is the only solid amber button.

## Longs have no stops; research runs sell them instead (2026-12-23)

**Soft stop.** A swing long that is down at least `max(2%, 2 daily moves)` from its average entry price must be proposed as a SELL card by the next hourly research run (daily move = `volatility20d / 15.87`). The private portfolio review now carries `avgEntryPrice`, `unrealizedPercent`, `softStopPercent` and `softStop` per holding; `null` means unknown and the run says so. Pair legs are excluded and keep their z, time and stop rules. It is still a card: nothing sells without your approval, so it does not limit a gap down or act between runs.

- The prompts and the packaged research skill no longer ask for a stop or take-profit on a buy. The skill zips were rebuilt; an installed copy changes only when re-uploaded.
- The app flags missing stops on shorts only. The stop column is now "Flags", the settings section is "Short stops", and the manual ticket refuses a stop on a buy while automatic protection is off. A long stop still live at Alpaca can still be cancelled from the app.
- With `AUTOMATIC_PROTECTION_ENABLED="false"` the `protection` health check and `unresolvedProtection` count only shorts, so a `PROTECTION_UNRESOLVED` alert now always means an unprotected short.

## Only shorts require stops (2026-12-23)

**A short needs a protective buy-stop. Nothing else waits on protection.** The owner removed the stop blocks on 2026-12-23. This replaces every older statement in this file that a buy needs a stop, or that an unresolved, mismatched or unhealthy stop blocks buys or pairs, whatever `AUTOMATIC_PROTECTION_ENABLED` says.

Removed: the stop a buy had to carry (cards, manual ticket, execution), the `PROTECTION_UNRESOLVED` gate on buys, sells and pair approval (including a broker trigger that differs from the approved one), `PAIR_STOPS_REQUIRED`, and the "Override: buy anyway" button, which has nothing left to override. A buy may still carry an optional stop, which is checked in full.

What remains, and why:

- **The short's own stop.** A new short, single or pair leg 1, carries a buy-stop at least 2% above its limit. Pair leg 2 waits for that stop to be live (`PAIR_STOP_PENDING`). An open short whose stop is missing, or a stalled protection monitor, blocks new short entries only.
- **Shares reserved at Alpaca.** A live stop holds its shares, so selling, covering, adding to that name or closing a pair needs the owner to open the holding and tap **Cancel this stop** (or **Cancel this broker stop**) first. The refusal names the holding. Stops are never cancelled automatically.
- **Unexplained open orders** (`EXTERNAL_ORDER`) still block, including a buy-stop left on a symbol that is no longer short, because it would buy shares if it triggered.
- With `AUTOMATIC_PROTECTION_ENABLED="false"`, Claude still may not attach a stop to a buy or propose a protect card. The flag now only decides whether long stops are armed.

## Strategy switch and pair trading (2026-12-18)

The owner retired day trading on 2026-12-18. The desk now runs three sleeves:

- **Swing trades, about 50%.** Positions are held 2 to 10 trading days. Entries come on multi-day strength or an orderly pullback, the target is about two average daily moves, and the time exit is around ten trading days. Live session data is used only for timing. There are no same-day round trips, by the owner's choice. Rebalancing is conditional on the live numbers: the scheduled runs propose 1-2 trims of the weakest holdings only while swing longs are above the 50% cap, and otherwise look for supported swing buys toward it, without inventing a thesis.
- **Pair trades, about 30%, gross across both legs.** Described below.
- **Cash, about 20%.**

The server enforces this with `swingLongPercent` 50 (`SWING_LIMIT`) and `pairSleevePercent` 30 (`PAIR_SLEEVE_LIMIT`). `grossPercent` 90 stays as a backstop and includes pair longs. `shortGrossPercent` stays 20, and the name and sector limits are unchanged. The hourly prompts (`integrations/claude-intraday-instructions.txt`, generating `claude-10` through `claude-15`) and the morning prompt were rewritten to match.

### Pair trading

A pair trade shorts one stock and buys a related one, then closes when their price relationship reverts. Both legs sit in one card.

- **Watchlist.** 52 pairs in `src/pair-watchlist.mjs`, plus 40 newly allowed symbols in `src/allowed-assets.mjs`. That file now holds the allowed list with no imports, which breaks an old import cycle.
- **Statistics** (`src/pairs.mjs`). Engle-Granger cointegration (OLS on log prices, ADF with lag 1 and a constant, MacKinnon 1994 p-values verified against statsmodels), an AR(1) half-life, and a z-score.
- **Filter ("middle ground").** Engle-Granger p below 0.20, return correlation at least 0.75, and half-life between 2 and 30 days. The z-score window is clamp(2.5 × half-life, 20, 60). Enter at |z| of at least 1.8 (lowered from 2 on 2026-12-23), exit at |z| of at most 0.5, stop at |z| of at least 3.5, and time-stop after min(20, 2 × half-life) trading days.
- **Data.** A D1 cache of daily closes in `pair_bars` (migration `0032`). It is refreshed by the `0 13 * * 1-5` cron and self-heals from the `*/5` cron when it is empty or stale. It reports to `health_observations` as component `pair_bars`.
- **Protection records and shorts.** Since 2026-12-23 a new short or pair entry is judged only on open shorts. Filled longs that never got a stop (the desk runs longs unhedged) had kept the shared protection health failing and refused every short with `PROTECTION_UNRESOLVED`. A short still needs its own stop, an open short with a missing or unresolved stop still blocks, and so does a protection monitor that did not finish a recent pass. The monitor also retires a finished entry that never had a stop once the broker shows its position is flat.
- **Signals.** `src/pair-signals.mjs`, exposed through the `get_pair_signals` MCP tool. `get_trade_context` gains a pairs section covering open pairs, sleeve use and orphans.
- **One card, one tap.** A pair parent card holds both legs, and one owner tap approves both. The server then creates two child orders bound to the parent's hash.
  - Leg 1, the short (or the cover on exit), is immediate-or-cancel.
  - Leg 2, the buy (or the sell), is sent only after leg 1 fully fills, and only within 10 minutes of approval.
  - The phone polls `POST /api/pairs/:id/advance`, and a `* * * * *` cron is the fallback.
- **Positions.** The `pair_positions` table (migration `0031`) holds states OPENING, OPEN, ORPHAN_SHORT, DRIFT, CLOSING and CLOSED.
  - A symbol in an open pair cannot be traded by a normal card (`PAIR_SYMBOL`).
  - An orphaned or drifted pair allows only reducing orders on the remaining leg.
  - A new pair is blocked while an orphan exists (`ORPHAN_PAIR`).
- **Closing.** The owner must first cancel the short's protective buy-stop. Until then the server refuses with `PAIR_EXIT_STOP_LIVE`. Stops are never cancelled automatically.
- **Entry protection.** Only the short leg carries a stop. The long leg has none, whatever the long protection flag says.
- **Size.** About two pairs at a time.

**Honest note:** academic evidence suggests pair-trading edges are thin after costs at small account sizes. This is an experiment, not a proven edge, and it is sized to match.

## A less blocky desk (2026-12-18)

The owner loosened the soft checks on a real-money desk. Integrity/hash, discrepancy and reconciliation, the `ACCOUNT_CHANGED` double read, auth/session/origin, ownership, the short's mandatory stop, every money cap (cash-only buys; 50% swing, 30% pair, 20% short, 90% gross, name, sector), the 09:45 ET open floor and the turnover cap are untouched.

| Rule | Before | After |
|---|---|---|
| Limit cushion (prompt, ticket, retry) | 0.50% | 1.00% |
| Card and context-proof lifetime | 60 min | 90 min (migration `0033`; 15/30/60 stay valid for saved rows) |
| Approved-to-dispatch window (`APPROVAL_EXPIRED`) | 60 s | 300 s (`claimMilliseconds` and `APPROVAL_WINDOW_MS`) |
| Pair leg 2, from the parent approval | 300 s | 600 s (`PAIR_LEG2_WINDOW_MS`, `pairLeg2ClaimMilliseconds`) |
| Pair evidence must outlive approval + leg-2 window + 1 min | 6 min | 11 min |
| Quote age (`STALE_DATA`); account and clock stay at 10 s | 15 min | 30 min |
| Protect-card spread (`WIDE_QUOTE`; crossed book still refused; orders stay 1%) | 1% | 2% |
| Pending cards (`PENDING_LIMIT`, migration `0034`) | 10 | 20 |
| Close buffer (`PACING_WINDOW`) | 30 min | 15 min |

The policy version is now `phone-live-v8-20261218`, so a card drafted under v7 can still be declined but not approved.

**"Retry with fresh data" now reprices from the live market at the tap.** It used the display refresh, which serves a quote cached for up to 15 seconds, returns at once while another fetch is in flight, swallows every failure and returns silently if the desk is mid-refresh; any of those left the refused limit in the ticket with no explanation. It now makes its own uncached read of the owner-only `GET /api/quotes` and refuses a missing, crossed or stale (over 30 minutes) quote with a plain message, preparing nothing. Buy or cover: `ceil-to-cent(ask x 1.01)`; sell or short: `floor-to-cent(bid x 0.99)`. A short's buy-stop is recomputed to stay at least 2% above the new limit (keeping the original distance if wider) and strictly above the ask. It still only fills the ticket: nothing is created or sent until the owner presses create and then approves with the normal tap. It stays hidden on pair parents and pair legs.

## The desk kept proposing the stops the owner had switched off

**Deployed 2026-12-14.** Going unhedged removed the *gates*, and left the *proposer* untouched. This tool description still said, in full:

> Instead of an order, send protect to put a stop on shares ALREADY HELD, for a holding `protection.positions` reports as coverage none or partial … it is accepted even while `protectionReady` is false, because it is the remedy for that.

That was right while stops were mandatory. Under an unhedged policy it is a standing instruction to undo the owner's decision, and the model followed it correctly. On 2026-12-11 a protect card for **KO — the largest holding, about 27% of equity — was proposed, approved, and armed a 7-share GTC stop**. A standing stop makes Alpaca report `qty_available: 0`, so all seven KO shares became unsellable, which is the precise complaint the unhedged switch was meant to end. The loop closed on itself: coverage reads unresolved *because* the account is unhedged, the bot reads that as a fault, and proposes the stop that re-creates the block.

- **The payload is refused** when `AUTOMATIC_PROTECTION_ENABLED` is `false`, with a reason that names the consequence rather than a code. The capability is not deleted: it still works for the owner by hand, and returns in full if the mandate is switched back on.
- **The description retracts the instruction too.** Refusing the payload alone would burn a research slot on a card that cannot be created, and the slot is the scarce thing — there are seven a day. The unhedged text also tells the model not to read coverage `none`, or an unresolved protection check, as a problem to fix.

Four planted regressions hold it: removing the refusal, inverting it, and freezing the description both ways.

**The same morning, the other half of the door was found open — live.** Gating the `protect` shape stopped protect-a-holding cards and nothing else. A *buy* may carry its own `protection`, and arming that reserves the shares it just bought. Two hours after the first fix deployed, card `9a3d91de` arrived: **BUY 1 PG at 173.15 with a 168.20/181.50 exit pair**, over a PG share an older stop had already reserved. Approving it would have left two PG shares unsellable. The owner declined it.

This was a wrong call on 2026-12-10, made deliberately and documented as *"a stop that is offered anyway is still checked in full."* The reasoning was that an offered stop is the owner's risk choice — but the owner's decision was to cancel stops **and stop creating them**, and it is not the owner offering it, it is the proposer. A buy wearing a stop rebuilds the block one share at a time. `create_trade_proposal` now refuses `protection` on an order while unhedged, and the description's exit-pair instruction is retracted on the same flag. The refusal keys off the flag, not the field: under a mandate a buy is *required* to carry one, so a blanket ban would block all buying — a planted regression covers exactly that.

**Why this one is worth reading twice:** the first fix was tested, mutation-tested, documented and deployed, and it was still only half a fix. What found the rest was not a test — it was watching what the desk actually proposed, two hours later, with real money behind it.

## An approved buy died on one bad quote tick

Card `9a3d91de` was approved at `2026-12-14T15:27:59.308Z` and refused half a second later with `WIDE_QUOTE`. No order reached the broker.

The owner's first guess was that the gate had compared against the quote from when the card was drafted, 18 minutes earlier. It had not: `snapshot()` fetches a live quote at approval, and a max-age check would have raised staleness rather than `WIDE_QUOTE`. The quote it refused was freshly fetched. It refused **because** that fresh quote was bad.

For a buy the limit is 1% of the midpoint, about $1.73 on PG at $173 — a spread PG does not trade at. What the desk saw was a crossed or degraded **IEX** book. The free Alpaca feed is one venue carrying a few percent of US volume, and its own book can momentarily cross or gap on a name trading normally everywhere else.

`readCurrentQuotes` already had a three-attempt reread. A stale quote used it; a wide one was explicitly excluded and passed straight through on a single read, and `REJECTED` is terminal — so one unlucky tick permanently killed an approved card and the owner waited for the next research slot.

A wide or crossed book now earns the same reread, with a 250 ms pause between attempts, because an immediate refetch tends to return the identical tick. **The guard is not loosened:** 1% is still 1%, and a book that is still wide on the third read is returned unchanged for the caller to refuse exactly as before. The pause is charged against `SYSTEM_MAX_AGE_MS` (10s), which starts before the account reads, so it is deliberately small. Five planted regressions hold it, including removing the reread, removing the pause, and stealing the spread verdict from the caller.

This replaces a test that had pinned the old single-read behaviour. That test was not wrong about ownership — the spread verdict does belong to the caller, and still does — it was wrong that one read is enough to establish the fact the caller judges.

### A refusal now records what it was decided on

`reason` held only `WIDE_QUOTE`, so after the fact a crossed IEX book and a genuinely wide market left identical records, and the quote behind card `9a3d91de` is simply not recoverable. `PRICE_MOVED` was equally mute about how far out of reach the market had gone.

The numbers are now journalled in `reason_detail` (migration `0029`) as `bid 174.05 ask 172.10`, or `limit 173.15 ask 174.02` for a price move — the approved limit against whichever side broke it.

**They are not folded into `reason`, and that is the whole design.** The browser validates `reason` as a bare code (`/^[A-Z][A-Z0-9_]{0,63}$/`) and compares it exactly in several places; a `reason` carrying digits and a slash would fail that validation and hide **every** proposal in the browser. That is the third-instance bug this repo already has a scar from.

For the same reason the detail is validated **at the display site, not in `validTradeIntent`**. A value that fails its check costs one line of text, never the card. Both layers pin a fixed shape — the journal refuses free text outright, so nothing a feed or a future caller returns can become arbitrary text on a card.

Eight planted regressions hold it: dropping the numbers at the validator, at the engine, and at the column; reporting the wrong side of the book; folding the detail into `reason`; displaying it unvalidated; never displaying it; and letting the journal accept free text.

## The spread check was not protecting the fill price

Buying the SIP feed would fix IEX, at $99/month. Before spending it, the guard itself was worth re-reading — and it had never been followed through.

A reviewed order is a **limit** order, and `freshness.mjs` already makes this argument about quote *age*: *"the owner-approved limit price, not the quote's age, is what caps the execution price."* The same is true of the spread, and nobody had said so. Marketability runs right beside the spread check and enforces `ask <= limit` for a buy, `bid >= limit` for a sell. **A buy that passes it cannot pay more than the owner approved.** A wide spread then means the *bid* is low, which costs a buyer nothing.

So on the order path the percentage spread check was never protecting the fill — the limit was. What it actually was is a data-quality guess about one venue carrying a few percent of US volume, and it fired on books that were not broken: card `9a3d91de` was refused over a $1.73 spread on PG.

**What changed.** The percentage check is gone from the order and drafting paths. The **crossed-book** check (`ask < bid`) stays for everyone, in `quoteNumbers` — that is data corruption, not a wide market. The percentage survives on exactly one path: **protect-a-holding cards**, because a triggered stop becomes a *market* order and nothing bounds its fill. That is the whole line — **a limit order is bounded by its limit; a stop is not** — and `dustExitMaxSpreadCost` still bounds the leniency there in dollars.

Three things fell out of it that are worth recording:

- **The per-symbol `WIDE_QUOTE` eligibility blocker became unreachable.** A crossed book never reaches `draftingSummary`: the context mint refuses it first, because the receipt cannot represent `ask < bid`. Removed rather than left as an untestable branch.
- **A re-validation in `draftingSummary` was pure redundancy.** `readCurrentQuotes` already rereads and throws on the same conditions at the quote source. It was found because *no mutation could tell it apart* — a surviving mutant as evidence of dead code rather than missing coverage.
- **The browser's explanation described the old rule.** It read "the bid and ask were too far apart, or the bid was above the ask." Only the second half is still true, and user-facing text that outlives its rule is the same drift class as the `reason` field.

The dust allowance also turned out to be partly vestigial: it was written for fractional stubs, and a protect card is whole-shares-only, so the fractional positions it was designed for can never reach it. Pinned in a test rather than quietly left misleading.

Eight planted regressions hold it, including removing the crossed check, restoring the percentage on the order path, dropping marketability so nothing bounds the fill at all, stripping the spread guard from the protect path, letting the context accept a crossed quote, and bounding a sell by the ask instead of the bid.

**This is the third time the same shape of bug has been found in four days,** and it is worth naming. A policy switch has to reach *every* reader of the policy, and they are not all gates: the server gate, the browser's mirror of that gate, and the instructions given to the model are three separate implementations of one rule. Grepping for the flag found the first. Grepping for the user-facing sentence found the second. Only watching what the desk actually *did* found the third.

## D1 free-tier reads ran out every day

**Deployed.** The desk read **5,399,765 D1 rows in 24 hours** against the free tier's **5,000,000/day**, so reads started failing account-wide every afternoon — `code: 7500`, and with them the app, not just tooling. Writes (27,538/100,000) and storage (7.29 MB/5 GB) were never close. It was reads, and it was not the trading path.

`wrangler d1 insights --sort-by reads` named the whole bill. The five worst queries were **3.95M rows, 73% of the total**, and all five were health-monitoring reads:

| rows/day | per call | calls/day | query |
|---|---|---|---|
| 1,522,686 | 906 | 1,679 | `SELECT * FROM health_observations ORDER BY ok,last_attempt DESC,…` |
| 894,335 | 456 | 1,959 | `SELECT COUNT(*) AS n FROM health_observations` |
| 712,000 | 351 | 2,027 | the `health_incidents` cap prune — **writing 0 rows** |
| 425,848 | 235 | 1,806 | 30 days of `research_runs` |
| 391,536 | 195 | 2,006 | `SELECT * FROM health_incidents ORDER BY …` |

**The tables are tiny — 470 observations, 100 incidents, 123 runs.** Size was never the problem. Every one of those queries sorts on an expression no index covers, so each call reads the *whole* table to return a bounded slice, and they were called ~2,000 times a day. A few hundred rows, read two thousand times, is a million rows.

Two fixes, both measured against the numbers above rather than guessed at:

- **The cron built the health page and threw it away.** `runChecks` ended with `return status()` — ten queries reading every row of the health tables — and `scheduled()` discards the result. 480 ticks/day × ~1,900 rows ≈ **900k rows/day for nothing.** `report` now defaults to false; only the owner's `/api/health` read pays for the page.
- **A `COUNT(*)` scanned the table for a number nothing renders.** It fed `observationCount`, which no client reads, and `observationsTruncated`, which is answerable by asking for one row more than the limit: `LIMIT 513`, show 512, truncated if 513 came back. **894k rows/day for one extra row read.**

Together about **1.6M rows/day**, taking the desk to roughly 3.8M against the 5M cap.

### Round two: retention is the read cost

The first pass took ~1.6M off and left ~3.8M, which is still absurd for a desk holding eight positions. The remaining spend had one cause, and it was not the queries — it was **how many rows those tables hold**.

`health_observations` held **470 rows, and 457 of them were stale passing history**: 232 `research`, 155 `requests`, 70 `quotes`, every one of them `ok=1`, retained 30 days. The health page displays **one row per component — about eleven**. So the desk was scanning 470 rows roughly 1,200 times a day to render eleven. Those sorts are on expressions no index can cover (`ORDER BY ok,last_attempt DESC,…`, `ORDER BY code='MONITOR_CAPACITY' DESC,…`), so there is no index that fixes it. **Retention is the read cost**, and that is now stated as such in the code:

```js
const OBSERVATION_RETENTION=7*DAY,INCIDENT_RETENTION=7*DAY,RESEARCH_WINDOW=16*DAY;
```

- **Successful, subject-scoped observations: 30 days → 7.** Failures are never aged out, and nor is anything an open incident still refers to. Projected ~470 → ~120 rows.
- **Resolved incidents: 30 days → 7.** This also makes the cap prune cheap, since that query's cost is just the size of the table it scans.
- **Research runs read: 30 days → 16**, with a covering index (`0027`). Sixteen days still spans the nine weekdays the grid shows even across two long weekends. Without the index, narrowing the window saves nothing — the scan happens either way.

**One change was reverted during the work, and the test is why.** Removing the cap prune from the per-observation path looked like free money: 2,053 runs a day, 346 rows each, **zero rows written**. It is not free. `resolved history cannot prevent a fresh critical incident or hide its diagnostic` failed immediately: with the table full of resolved rows and no prune, a genuinely new critical failure is silently refused a record. The prune stays; its guard is now an `OFFSET` probe rather than `COUNT(*)`, and shrinking the table is what makes it cheap.

**An honest gap in the new tests.** Mutating `ok=1` out of the retention delete **survives**. The reason is real rather than a missing assertion: a tick reopens the incident attached to a stale failing observation, so every failing row ends up protected by the open-incident clause regardless. No constructible case separates the two. The clause is kept as a statement of intent — failures are never aged out — and is explicitly not claimed as covered.

### Round three: measured, then the index that was unusable

Round two was deployed and **measured**, which corrected the model. `health_incidents` fell 100 → **21 rows**, as projected. `health_observations` fell 470 → **370**, not the ~120 projected — because most of those rows are *actively refreshed*, so a retention window never reaches them. The 30-days-of-history model was wrong.

What the data actually showed:

- **`research` mints two permanent observation subjects per hourly slot** — `research-20261211T20` and `research-20261211T20.start` — 14 new rows a day, never reused, 232 of the 370 rows. They keep a fresh `last_attempt` while their slot is inside the watchdog's look-back, so retention only bites once a subject goes quiet. `OBSERVATION_RETENTION` is therefore **2 days**, not 7: the page shows a component's newest row and every live component refreshes every tick, so a longer window buys nothing and is paid for on every read.
- **The existing index could not serve the page's sort.** `health_observations_failure` is `(ok,last_attempt)` ascending; the query is `ORDER BY ok,last_attempt DESC,component,subject`. Mixed directions make it unusable, so SQLite scanned the table and then sorted it — which is why it read ~900 rows to return 470, nearly double the table. `0028` adds an index matching the ORDER BY exactly and removes the sorter pass. **This is the one change whose benefit grows rather than decaying:** the read now tracks the table size instead of doubling it.

**One change deliberately not made.** Dropping the page's `LIMIT 513` to ~64 looks like the obvious next step once the sort is indexed, since the client only ever renders one observation per component. It would break the page. Every row refreshed in the same tick shares an identical `last_attempt`, so ties are broken by `component` alphabetically — and `research` sorts **last** of the eleven components while holding the most rows. A small limit would truncate exactly the research row the page needs. Fixing that means changing what the endpoint returns, not just how much.

### Verified after deploy

Measured on the live database, not projected:

| | before | after |
|---|---|---|
| `health_observations` | 470 rows | **124 rows** |
| `health_incidents` | 100 rows | **21 rows** |
| page query plan | scan + `USE TEMP B-TREE FOR ORDER BY` | `SCAN … USING INDEX health_observations_page`, **no sorter** |

The query plan is the half that matters most: the temp b-tree was why a 470-row table cost ~901 rows to read. With the sorter gone the read tracks the table, so the biggest query goes from ~901 rows a call to ~124 — about **7×** — and the five tracked queries together should fall from 3,965,551 to roughly 370k.

**What is not verified, and will not be for a day.** D1's `rows_read_24h` is a rolling 24-hour total and the account spent this day over its cap, so the headline number still carries the old traffic. The per-query figures above are from `d1 insights` over that same poisoned window.

**The honest remaining unknown is the tail.** `rows_read_24h` was 5,399,765 while the five queries `d1 insights` tracks accounted for 3,965,551. **About 1.45M rows a day are in queries it does not itemise** — below its reporting threshold individually, and now the largest single block of the budget. Nothing above touched them, because nothing above could see them. If the limit is still being hit after a full day on this code, that tail is where to look, and finding it needs a different instrument than `d1 insights`.

**What is still outstanding, honestly.** The cap prune is the worst query left per unit of value — 2,027 executions a day, 351 rows read each, **zero rows written**, because `health_incidents` holds 100 rows and the guard only fires at 255. It cannot be fixed by an index: the `(SELECT COUNT(*) …)` guard is re-evaluated per statement, and the statement is appended to every failing observation rather than once per tick. Removing it there would let the table exceed its cap between ticks, so it needs a cheap capacity probe rather than a deletion. That is a measured change, and measuring it needs a read budget — which the account did not have when this was written.

**Pending deploy — a holding you already own can be given a stop:** **1084 unit tests** and the four native runtime checks pass locally. Not yet deployed.

AMZN, MRK and KO held no stop — about $1,072 unhedged — and there was **no way to add one.** Protection only ever arrived attached to a new purchase: `trade_protection_claim_scope` and the store's parent query both require a parent *buy* whose own payload carries the stop and whose `filled_qty` covers the shares. A holding whose reviewed range was retired (AMZN and MRK via `OWNER_CANCELLED_PROTECTION`, KO via `OWNER_OVERRODE_BLOCK`) or bought outside the app was therefore permanently unprotectable, and the only remedy offered was to sell it.

A **protect card** is now a card kind of its own: a real `trade_intents` row whose payload is `{protect:{symbol,qty,stopPrice,timeInForce,extendedHours[,takeProfitPrice]}}` and which carries **no `order` key at all**. It reuses the existing review, payload hashing and passkey approval unchanged; its stop is claimed by the same protective journal and placed by the same battle-tested preflight, which already verifies the broker freely holds the shares.

- **Not overloading `order.side='sell'`.** That was the obvious shortcut and the single most dangerous failure mode available: the execution engine could then pick the card up as a real sell. Instead the absent `order` key makes any code path that assumes an order fail loudly — which it did, immediately, catching a live bug where the inbox valuation read `intent.payload.order.symbol` for every card. `live-execution.mjs` also refuses a protect card by name with `NOT_AN_ORDER`.
- **Exempt from the `protectionReady` gate, deliberately.** That gate is what this card exists to resolve; gating it would deadlock the owner into selling. A buy card in the same state is still blocked and still says why.
- **No turnover, no cash.** The pacing query filters `client_order_id IS NOT NULL`, so protect cards fall outside it for free — which is also correct, since arming a stop is not turnover.
- **Approval cannot go stale.** The claim requires `state='APPROVED' AND expires_at>now`, so an approval cannot place a stop days later at a price the market has left behind.
- **A take-profit must span at least 3%** between the stop and the target (`MIN_PROTECT_BAND_BASIS_POINTS`), and the approval-time check re-reads the quote and refuses a stop that is not at least 2% below the current bid.
- **The card reports the stop, not itself.** An approved protect card's own row only records that the owner approved; whether the *holding* is protected is a fact about the child order. So the card reads its child: `Protected. Alpaca is holding a 6-share stop at $95.00`, or plainly says the stop never landed, or that it could not be confirmed and the shares must not be assumed covered. "Approval recorded; order not submitted" is true of the row and the worst available answer to someone asking whether their shares are covered.

The client is the half that could have silently cancelled the whole feature. `validTradePayload` refuses any card it cannot fully verify, so an unknown card shape is a card the owner **never sees** — the server would accept it, the phone would buzz, and Proposals would be empty. That is [the same contract drift](#a-broker-moved-stop-blocked-every-buy-for-nine-days) that hid a control for nine days. A protect card now has its own validator, its own renderer (rather than conditionals threaded through the order card, which must never misreport an order), and its own approval-term comparison, so an approval cannot bind a stop price the owner was not shown. Eleven planted client regressions are each caught by a test; two early survivors were real gaps, including one where the approve path compared only the hash and the evidence and would have accepted drifted terms.

**Previous release — December 2, 2026, a stop no longer strands the shares it does not hold:** Worker `8d61e9a3-5e7e-4f83-9a9c-4b432caae09e`, **1010 unit tests**.

`PROTECTED_POSITION` refused any second order on a symbol with an open order, so ARCC's 0.4964 free shares were unsellable behind a trailing stop covering the other 2 — four attempts in one session, three refused this way. **A sell of the free remainder is now admitted beside a native protective stop.**

Overselling was never what that rule prevented. Two independent guards already block it: `INSUFFICIENT_SHARES` bounds every sell by Alpaca's own `qty_available`, which excludes the stop's reserved shares, and account eligibility requires `no_shorting` with a 1× multiplier, so the broker refuses a negative position outright. An earlier note in this file characterised the relaxation as an oversell hazard; that was wrong, and the owner was told so before deciding.

Scope, each boundary covered by a test and a planted regression:

- **Sells only.** A buy never joins an open order on the name.
- **Native protective stops only** (`stop`, `stop_limit`, `trailing_stop`, in a working state). A reviewed resting order or exit pair still blocks both sides: both can fill on a later session with no fresh quote or risk recheck, so their reservation is not something a second card may trade against.
- **Still bounded by `qty_available`.** Selling into the stop's shares is refused `INSUFFICIENT_SHARES` at approval, and nothing reaches the broker.
- **One definition.** `nativeProtectiveStop` is exported from `live-risk.mjs` and used by the review gate, the drafting context and the holdings view, so the screen cannot hide a Sell the gate would accept — the same drift, in reverse, as offering one it would refuse.

The drafting context now separates the two lists: `blockers` is the buy side, `sellBlockers` and `sellAvailableQty` govern a sell. The hourly prompt says which is which, because the single word "blockers" is what made Claude skip the name.

A third cause, found in the same session's receipts: **an open order reserves the whole symbol, not just its own shares.** ARCC held 2.4964 shares with 2 reserved under a native trailing stop. Claude drafted a sell of the free 0.4964 four times, reading "sell unreserved shares only" as licence to sell the fraction, and the server refused `PROTECTED_POSITION` three times because the check is per symbol, not per share. The hourly prompt now says so explicitly and names the failure, so the slot is not spent re-drafting a card that cannot pass. **The rule itself is unchanged**: two orders contending for the same shares is an oversell hazard, and whether to relax it to the broker-reported available quantity is the owner's decision, not a bug to fix quietly.

Roughly four in ten approved orders were being refused. Counted from the journal: 35 filled, 24 blocked, 4 expired, 1 declined — and **19 of the 24 blocks were the approval-time quote re-check** (PRICE_MOVED 11, WIDE_QUOTE 5, STALE_DATA 3). Two causes, both now fixed.

- **Limits were priced at the touch.** The gate requires the limit to still be marketable when the owner approves — a buy needs `ask <= limit`, a sell needs `bid >= limit` — and a card waits a **median 5.8 minutes** (worst observed: 53) before that happens. The owner's own decision takes under a second; the card simply sits until they look at it. The hourly prompt now requires a buffer: sell at the fresh bid minus `max(1c, 0.20%)`, buy at the fresh ask plus the same. This is nearly free, because **a marketable limit fills at the opposing quote, not at the limit** — the buffer only widens the worst case accepted in a gap. On 2026-12-16 the owner asked for more room for day trading, and the buffer went from 0.20% to **0.50%** in both the hourly prompt and the browser's "Retry with fresh data" repricing (and to **1.00%** on 2026-12-18, see "A less blocky desk"). A stock that moves 3% a day, like MU, drifts about 0.4% in the six minutes a card typically waits. The marketability gate itself is unchanged: an order still never pays more, or sells for less, than the exact limit the owner approved.
- **There was no buy-entry pricing rule at all.** The prompt told Claude how to price exits and said nothing about entries, which is why MRK, IEF, NVDA, UPS and HPE buys were refused for the same reason the ILMN exits were.
- **The dust-exit value ceiling stranded real stubs.** `dustExitMaxValue` was $60; a 0.499-share GH holding worth $82.54 was refused `WIDE_QUOTE` with no other way out of it, and this desk is the only route to the account. The ceiling is now $120. **`dustExitMaxSpreadCost` stays at $4**: the dollars given up are unchanged, and at the new ceiling that cost ceiling binds before the 25% percentage allowance does, so a larger value cap cannot widen the worst loss. Ordinary sells keep the 1% spread guard.

Context for both: **16 of the 24 blocked orders were fractional stubs worth $6–$82**. Odd lots of high-priced names quote widest on IEX, so they attract both failure modes. Not creating sub-scale positions in the first place remains the structural fix.

**Previous release — December 2, 2026, the repaint audit:** Worker `2109a92b-00a0-4678-953a-65463bb24023`, **1001 unit tests**.

The range buttons on a position felt laggy. The click costs 4–8ms; the screen simply never repainted. One missing-repaint bug, found three times, plus a chart being destroyed on a timer:

- **The position screen was never repainted on a range change.** Its own range buttons kept the old selection and its chart the old data until the next 30-second auto-refresh. Every screen that draws history is now repainted together, through one function, because each loader used to name its own subset and whichever screen it forgot went stale.
- **Switching the comparison index** updated the Holdings table but left the position's "Against SPY" panel on the old index.
- **Toggling an overlay** redrew the Holdings chart but not the identical one on Today.
- **A routine refresh tore down the chart the owner was reading.** The chart host was a fresh element on every repaint, so the mount guard saw a new host and rebuilt the TradingView chart — discarding zoom and pan twice a minute. The host now persists per symbol and range: a refresh keeps it, a range change replaces it, leaving the screen drops it.
- **The Sell button sat past the right edge** of the holdings table at common widths, so the row's only action was off-screen until you scrolled sideways. The action column is pinned while the figures scroll under it.
- Unstyled-but-rendered classes found by scanning the stylesheet against what the app actually emits — a native `datetime-local` input kept the browser's light chrome on a dark card. 24 rules for the card layout the table replaced were deleted.

Swept by hand afterwards at desktop and phone width: every tab, every range, every chart style, the filter chips, sort, direction, search, position open and return, the ticket, the research index and the health grid — no console errors, no horizontal overflow, nothing over 120ms.

**Previous release — December 2, 2026, one basis for "today", and no dead controls:** Worker `a568de33-aa10-4c53-b93a-c5050c0082d3`, **999 unit tests**.

Four defects the owner found on the live desk:

- **Two screens disagreed about "today".** The hero showed holdings-only intraday P&L measured against holdings value; Holdings showed account equity change measured against starting equity. Both were correct and neither said what it measured, so `+$19.21 · +1.57%` sat beside `$9.79 · +0.39%` for the same session. The hero now quotes the **account's own** change over the charted period — the same figure Holdings reports as Period P&L — and the holdings-only figure is kept in the sub-line, labelled **Holdings today** so it cannot be read as the same measurement.
- **Nothing in the sub-line was coloured.** `changeClass()` emits `is-positive`/`is-negative`, and several rules were written against `.up`/`.down`, so they matched nothing: the sub-line figures, the holdings table's change columns and the position price line were never coloured at all.
- **The area button did nothing.** It set the chart style and the renderer ignored it. The account chart now fills under its line, per session, with the closures still drawn as breaks.
- **The candles button could never do anything** on the account chart, because account equity is one value per bucket. It is no longer offered there rather than being rendered disabled beside an apology. Candles remain on every holding, where real highs and lows exist.

**Previous release — December 2, 2026, the live quote and the slot grid:** Worker `d6367f47-d528-4eb0-8785-489a1df21396`, **997 unit tests**. The two screens the previous release left out now have real data behind them.

- **A pending card shows the quote it is being decided against.** New owner-only read route `GET /api/quotes?symbols=…` (`src/owner-quotes.mjs`): a fixed-origin IEX read for between one and eight symbols, each of which must be in the verified trading policy — an arbitrary ticker is refused rather than proxied. It reports bid, ask, spread and the observation time, and the card states plainly whether the limit could cross the **observed** book. A crossed, zero, undated or future-dated book is reported as *no price*, not a bad one. `canExecute` is false and the note says the approval-time check re-reads the quote and applies the spread, price and freshness rules; this display is not that check. One read per desk refresh, only while something is pending, so the free data plan's request budget is unaffected.
- **Status & Alerts has the research-slot grid**: nine weekdays by the seven Eastern slot hours, drawn from the run receipts' own keys (`research-YYYYMMDDTHH`, or `manual-…` for an owner re-run). It shows where the failures actually sit — the first slots of the day — which a list of receipts never did. The browser has no trading calendar, so a day with no receipts at all is marked **unrecorded**, not a row of failures: a market holiday and a day the scheduler never ran look identical from here.
- **Fixed, caught by a test:** repainting the cards after a quote refresh left Approve enabled on a card that must not be approvable, because freshly rendered buttons start enabled. The repaint now re-applies the control state in the same tick.
- **Fixed — a stale book presented as the market.** The route accepts any observation at or before now, so after the close the provider's last quote is hours old and the card read "Quote right now … could fill on the observed book". Beyond a minute the heading becomes **Last observed quote**, the figures stay (they are a real observation) and no fill judgment is drawn.
- **Fixed — one unlisted symbol blanked every card.** A quote request containing a since-delisted ticker was refused outright, so a single stale card removed the quote block from all the others. Out-of-policy symbols now come back as no price, are never sent to the provider, and a request with nothing priceable spends no provider call at all.

**Previous release — December 1, 2026, every screen matches its approved layout:** Worker `b02435b6-b52d-4158-8098-96dbd2924ac1`, **986 unit tests**.

Following the shell and Today/Holdings rebuild below, the remaining screens now match too:

- **A position is its own screen**, reached from a table row and left with Back, not a row that expands in place. It carries the symbol header, price, Sell, the candle chart, and three panels — Your position, Protection, Against the chosen index. The rail keeps Holdings lit while you read one.
- **Approve is two columns**: the order, its sizing line (`About $400.00, leaving $600.00 in cash`), a draining review-window bar, the stop/target shape with its reward:risk proportion, and the limit checks on the left; Claude's case, what would make it wrong, the sources, and what approving actually does on the right. Previously the reasoning sat above the buttons, so the owner scrolled past it to decide.
- **The order ticket prices itself as you type** — cost, cash after, most you can lose, stop distance, share of the account — and shows nothing for a figure it cannot verify.
- **Research has an index beside the reading pane**, listing each report's slot, source count and whether its coverage was thin.
- **Status & Alerts shows component state on the screen**, one tile per component with its last success, instead of inside a disclosure.
- **Fixed, caught by a new test:** the Back control rendered and named its destination but had no click handler at all.

Both of these shipped in the release above.

The screen is now the one the mockups described, rather than the tab strip that preceded them:

- **A full-height left rail** replaces the horizontal tab strip and the "Your portfolio." masthead. It carries the holdings count, a pending-proposal badge and an attention dot for Status & Alerts, so the counts are visible without opening a tab. Below 900px it becomes a bottom tab bar with 52px targets.
- **Today is two columns.** The portfolio hero — value, today's change, chart, range and chart-style pickers, period O/H/L/C — shares the wide column with the alert feed, and pending decisions keep their own column where nothing can push them below the fold. On a phone the value and chart lead, then the decisions.
- **Holdings is one scrollable table**: Position, Last, Today, selected range, index gap, Value, Open P&L, Stop and the Sell action. A row expands in place into its existing detail panel and candle chart, so opening a position no longer loses the comparison.
- **Back actually goes back.** The desk looked like pages but behaved like tabs, so following an alert into a card left no route to where you started. There is now a real back stack, and the control names the screen it returns to.
- **One chart style for the whole desk.** The expanded stock chart kept its own setting, so choosing Candles on Today left the holding chart a line. Candles draw wherever verified OHLC bars exist; the account-equity series has one value per bucket and no high or low, so its Candles button is disabled and says why rather than inventing a bar.
- Status that is not a control no longer looks like one: the market state and the last-read time are plain text, and figures do not wrap.

**Preview harness:** `npm run preview` now answers Alpaca read paths in-process (`scripts/preview-broker.mjs`), so `broker-status`, `position-valuation`, `closing-valuation`, `holding-history`, `portfolio-history` and `holding-details` run their **real** parsers against invented prices. Any write, unknown path or unexpected origin is refused. Only the desk state — pending cards and reviewed stops — is stubbed (`scripts/preview-desk.mjs`), and that stub refuses every decision. It is loopback-only, holds no credentials and is never imported by the deployed Worker.

**Previous release — November 27, 2026, proposals visible again and the chronic MCP fault silenced at the source:** Worker `164d772a-e360-497c-8740-4ae3bbc6d406` is deployed after **960 unit tests, four isolated native runtime checks and the release gate**. The `requests/research-protocol` incident — generation 685, the most-repeated in the system — was this app classifying its own configured `maxSubscriptions: 0` refusal as a backend outage. It was captured live in a worker tail during the 12:00 run, reproduced exactly against the real SDK, and is now excluded by a mutation-tested guard. It never cost a run. Separately, the connector was found with `get_trade_context` and `create_trade_proposal` reset to "Needs approval" by the November 25–26 schema changes; after the owner restored them, the 12:00 run completed `report_created` with one card. See **Health alerts** and **Research and operational monitoring** below.

**Previous release — November 26, 2026, quiet health alerts:** Worker `f8f5e77b-8b4f-4d1f-8555-21c58ddc3d98` was deployed after **957 unit tests, four isolated native runtime checks and the release gate**, digest `68b441e9244b23439573fa4d1b405850778bbec2c4b910150051765cad225e2c`. Migration `0025_sustained_health_alerts.sql` is applied remotely and the three health triggers were verified in production.

**Preceding release — November 26, 2026, exit pairs and open churn:** Worker `247e39aa-d335-4a98-895e-934f7bfc95bb`, **951 unit tests**, digest `f665f6400fea529a881f87c8b4fec5c605f2b27a07bfd063e27e498771abec9d`. Migration `0024_take_profit_exits.sql` is applied remotely and the new column was verified present in production.

This release **removes the day-trade guard** shipped hours earlier in `66eb05b8` (see below — it enforced a rule that no longer exists), adds optional **take-profit exit pairs**, raises **daily turnover from 50% to 150%**, and attaches a position's exit the moment its fill is observed rather than on the next five-minute cron. Policy version is `phone-live-v6-20261126`.

**Superseded release — November 25, 2026, day-trade guard:** Worker `66eb05b8-fa37-4726-a4c8-5093797e3ec0`, digest `8f8690844e853347770116415976121d699b8106baec24defe35c8d3e5a12d67`. Its day-trade limit was wrong and was removed the next morning; its dust-exit fix remains.

**Preceding release — November 25, 2026, resting orders and wider churn:** Worker `8e7d130d-cbcf-46f3-9143-7e00ac7c0dac` was deployed after **938 unit tests, four isolated native runtime checks and the release gate**, digest `f173cdfb1ba9a5290eb1e5075f469daddab819f50e0bda3251d21d38f8885b0a`. Migration `0023_resting_orders.sql` is applied remotely and the three new `trade_intents` columns, two indexes and three triggers were verified present in production. Policy version is now `phone-live-v5-20261125`, which invalidates any card drafted under v4: such a card can still be declined but not approved.

This release adds **resting GTC orders** (approve once, the broker holds the order across sessions until it fills or its owner-approved expiry), raises **daily gross turnover from 20% to 50%** and **gross exposure from 80% to 90%**, and raises the per-slot research budget from three proposals to five. The seven scheduled task prompts were resynced to match. No live order was sent during verification.

Still outstanding after this release: an automatic **upside** exit. Every reviewed buy already carries a mandatory GTC protective stop, so the downside leg of a bracket exists; a take-profit target does not, and adding one needs Alpaca's OCO order class because the stop already reserves the shares. That is the next change, not part of this one.

**Previous operational release — November 18, 2026, 12:23 Eastern:** Worker `bec7d49a-9c2c-4969-8da5-41e5177ee24a` passed **870 unit tests and four isolated native runtime checks**, independently reviewed. Exact release digest: `2388d01b24289331a23232253be61a82f8eaf09aab1072891c433fdfeb84e371`. Hosted authentication/private-file/exact-asset checks and both research MCP protocol modes passed with the same nine tools and no approval/execution tool. All active requests share **Proposals**; its collapsed New order ticket is also where Holdings Buy/Sell opens. Holdings contains **Recent orders** and no ticket.

The owner explicitly approved **permanently removing timed order spacing** and extending today's existing higher-turnover profile through **15:30 Eastern /20:30 UTC**. That profile uses120% daily gross turnover,10% per order/name,80% total and25% sector exposure; all spent turnover is retained. The unchanged base turnover/exposure budgets return at the cutoff, with **zero timed spacing**. Stable cash-only activation is separated from execution-policy revisions, so existing owner consent and protective-stop maintenance continue without reactivation. No borrowing, exact owner approval, available shares, one active discretionary order, reconciliation and fresh market checks remain binding.

Approval-time quote, broker clock and coherent account data must satisfy the existing **ten-second** freshness rule. New proposals retain up to 90 minutes of review, subject to earlier policy expiry. Temporarily old quote responses now get **up to three quote GET reads within the same tool call**. The entire account is not repeatedly reread, and a POST or uncertain submission is never retried. Persistently stale quotes still fail; spread/price/cash/protection checks are unchanged. A regression verifies the conservative free-plan request budget (35 combined calls for the all-stale owner rejection path).

Owner-approved fills verified today include NEE2 at84.56, KO2 at98.10, DIS2 at120.2763, and TECH0.447199316 sold at72.722. NEE/KO/DIS exact protective stops were NEW at the16:53Z read; those observed states do not guarantee future execution. Initial DIS/TECH pacing rejections and later UPS/TXG stale-data rejections remain immutable; no rejected record was force-submitted. Codex creates pending owner reviews only. The private29-holding assessment is `.local/portfolio-review-2026-11-18.html` and its Markdown companion.

**Claude runtime evidence:** Actual same-day Claude card receipts were empty at the12:27 check. Research ran at10,11 and12 Eastern; noon failed with TOOL_LIMIT at12:10 after its second context failed on a stale IEX quote and a third call exhausted the two-context quota. The transcript confirms this sequence; schedule names alone are not proof. The deployed quote helper now retries inside that context call without spending another Claude context budget. No extra Claude run was initiated for this repair, and the next actual scheduled outcome remains unverified. Earlier saved schedule prompts remain active; historical research failure receipts are preserved.

**Earlier chart/session release — November 18, 2026:** Worker `ced1e767-e057-41d9-9e2b-838915272099` is deployed. Final verification at `2026-11-18T14:36:50.413Z` passed **828 unit tests and four isolated native runtime checks**, digest `f1ea7f11decc18d4730c1d16aa5e1797261f3b96c957036c202c77a7b68e8893`. Hosted exact asset/authentication checks passed, and the signed-in desk verified actual dark HPE candles, price/time axes, volume, and the simplified manual ticket. Closed-session live probes verified close-based values for all 29 positions and all seven account ranges. This earlier release preceded activation of the temporary transition described above.

Today's 09:00 Claude task launched at 09:16 but stopped before obtaining a lease because its connector tools were unavailable. The connector was connected with all nine tools Always allow. After restoring its selection and preloading tools, a fresh Sonnet session successfully called only the public `get_research_policy` tool at `14:39:01.194Z`. This verifies fresh-session connector access, not the next automatic task or any trade proposal. The missed morning receipt remains visible. No live order or research run was initiated as a test. See [the verification record](VERIFICATION-2026-11-18.md).

At **2026-11-17 00:59 UTC / November 16, 19:59 Eastern**, owner activation and separate Claude trade-draft opt-in were verified in D1. A real Claude UI call to `get_trade_context` returned enabled trading, `canExecute: false` and 29 positions. These setup actions are complete; do not repeat activation or enroll another passkey.

The existing live Alpaca keys are encrypted Cloudflare secrets. The real account has a 1× maximum buying-power multiplier and no short selling. The owner passkey and Home Screen app are enrolled. The user previously confirmed receipt of a Cloudflare-sent test notification; that confirmation applies to that test, not every subsequent alert.

The active app is [Trade Review](https://trade-review.<your-subdomain>.workers.dev/index.html?phone=1). The old local strategy sources were archived (172 files). On Oracle, 59 main and 15 shadow source files were archived, legacy writer units masked, and legacy directories protected against restart. No broker order was canceled. A read-only transition check found all 29 holdings in the verified asset universe and two existing protective orders. No real order was placed as an implementation or verification test.

**Previous period-performance release — November 17, 2026, 21:48 Eastern:** Worker `dd312d48-5c24-4eb2-9939-b45e294bcb50` is deployed after 788 unit tests and four isolated runtime checks. Exact verification at `2026-11-18T02:46:45.937Z` covered digest `8fce1d6edcbba83fde5e34bdc5550874fc63af7ed737623b4a2ffa9552d8266b`. Hosted asset/authentication checks passed. The authenticated owner desk verified shared 1D/1W/1Y controls, actual account P&L and return, 29 weekly stock charts, inception coverage and chart point inspection. Local read-only probes covered all seven ranges. No live order was sent. See [the current verification record](VERIFICATION-2026-11-18.md).

**Previous account-summary release — November 17, 2026, 20:33 Eastern:** Worker `95792458-baa6-42c2-8f00-8d49a26e03e8` was deployed after 747 unit tests and four isolated runtime checks. Verification at `2026-11-18T01:32:58.045Z` covered digest `345b3bd8929ac59fb31b7675d27702781fd0321b35675d5cc210887401542457`. Hosted authentication/private-file and exact-asset checks passed. The signed-in owner UI showed all four new summary metrics with actual Alpaca balances and the user-configured USD 3,000 baseline. No live order was sent.

**Previous dark-interface release, verified November 18, 2026, 01:23:48.602 UTC / November 17, 20:23 Eastern:** 742 unit tests and four native runtime checks passed for digest `e573cc92ebf253d5be4d6bb41c17aa42e88fa52d806d6fb036cccd200d99a4ec`. Migration 0019 is already applied remotely. Worker `7947379d-540b-49ad-b805-bc7b3a4999ce` is deployed. Its hosted private-API/bootstrap and cross-origin denials, private-file exclusion, and exact public asset hashes passed. The nine-tool MCP hash remains `67e04ddc57a76a31652e39ff6fdc147c1fe8d90d234494b1d80f4f22d1a2c595`. The authenticated live desk showed all 29 holdings and 29 1D charts; HPE details returned complete-window DIV coverage with no matching records, four news items and a saved Claude rationale. No private portfolio snapshot existed yet for that details view. The previous 15:00 research failure remains recorded. A separate false protocol alert was traced to the SDK’s optional SSE GET receiving the expected stateless 405 response; the narrow fix passed regression and native tests. Unsupported methods, authentication failures and malformed POST protection remain intact. The repaired protocol check was OK at the 01:24:52.600 UTC health observation; the only remaining failed observation/active incident was the earlier research run. This is not a claim that tomorrow’s research has succeeded. See [the current verification record](VERIFICATION-2026-11-18.md).

The core price and approval controls remain in place: new cards allow up to 90 minutes of owner review (60 until 2026-12-18), preserving legacy deadlines; the shared quote-spread cap is 1.00% of midpoint. New-card creation and execution use the same quote, exact limit and protective-stop checks. A buy's ask must remain at or below its reviewed limit and a sell's bid at or above it. Quote freshness, no borrowing and explicit owner approval remain mandatory. The historical false missing-order discrepancy was explicitly acknowledged after fresh verification; its immutable audit and rejected order record remain intact. No live order was sent by the assistant during this release's implementation or verification.

**Owner-approved live result (18:31:03Z read):** The third HPE card filled two shares at average 45.8495 under the reviewed 46.10 buy limit. The broker then showed a NEW, unfilled GTC sell stop for those two shares at the approved 45.31 trigger, regular session only. About 101 seconds separated the entry fill and protective-stop submission; protection was not atomic with entry. The pre-existing fractional HPE holding is not covered by this new two-share stop. This verifies the observed order states, not a future stop fill or guaranteed sale price. No legacy sell card was created; the unsaved MU form was cleared. The current local research instructions target at least three supported proposals per trading day, with at most three cards per hourly run; they do not require unsupported cards or promise executions. A saved prompt is not proof of the next scheduled outcome.

## Owner desk

The dark interface has four tabs: **Holdings**, **Proposals**, **Status & Alerts**, and **Research**. Holdings includes every current broker position, including legacy positions; no fixed ticker list or sample holdings is used in production. Every active request is in Proposals; completed order history stays in Holdings. A manual ticket asks for the symbol, side, shares, limit price and required buy protection, without asking the owner for research, a rationale or sources. Its review identifies it as an owner-entered order and still requires explicit approval and the same safety checks. Claude proposals preserve their durable creation receipt and retain their required rationale, risk, sources and exact approval terms.

The top summary has exactly four metrics: **Available cash**, **Invested**, **Unrealized P&L**, and **Total change (%)**. Available cash is max(0, min(broker cash, non-marginable buying power)); unavailable inputs stay unknown. It is a display observation before app order checks, reservations and safety buffers. Invested is the displayed market value of all current holdings; unrealized P&L is their exact-decimal total against the cost basis of remaining shares. Total change compares displayed account equity with the owner-supplied `PORTFOLIO_INITIAL_CAPITAL=3000.00`; it is a whole-account starting-balance comparison and is explicitly not adjusted for subsequent deposits or withdrawals. Current values are never hardcoded. Search and chart ranges do not alter these account metrics.

Outside the official regular session, stock marks, stock-history windows and account-performance displays use the latest completed regular-session close, including during premarket, overnight, weekends and holidays. The desk labels that timestamp. Cash, current share quantities, cost basis, order availability and execution checks still refresh from Alpaca; changed quantities or cash can therefore change those observations. Holding values use current shares and verified closing IEX marks, while account equity uses the broker's regular-close history. Missing closing evidence stays unavailable rather than falling back to extended-hours prices. During the regular session, current broker observations resume. Closing display data are never executable quotes.

Expanded holdings retain purchase cost for the remaining shares, current worth, dollar/percentage unrealized and intraday P&L, and per-share prices. Missing values remain unavailable. Unknown acquisition dates remain **Unknown**; a new app fill does not establish the age of a mixed legacy holding.

Search uses the holding symbol. Ten sort choices cover name, current worth, purchase cost, unrealized P&L dollars, overall percent, today P&L dollars, today P&L percent, today stock-price change, selected-range stock-price change, and shares. Missing sort values stay last in either direction.

The same **1H, 1D, 1W, 1M, 3M, 1Y and 5Y** controls drive both stock charts and the selected-period account view. These are trailing ranges: 1D covers 24 hours and 1W seven days ending at the current regular-session cutoff, or the latest completed regular close while the market is closed. Month/year ranges preserve New York wall-clock time with month-end clamping. The **Portfolio performance** panel shows period P&L dollars, period return, and an actual account-equity chart, including cash and positions since sold. Touch or move over the chart, or use its keyboard-accessible slider, to inspect an observation's timestamp and equity. Requested dates, actual observed dates and the check time are shown; expandable details provide starting/latest equity, net external funding and coverage. Search and current holdings do not determine account-history results, so this also works for an all-cash account.

Period P&L is observed ending equity minus starting equity minus independently verified external funding. Dividends, interest and fees remain investment outcomes. Percentage return is a simple return only when starting equity is positive and no nonzero external transfers occurred; it is unavailable when funding occurred, and both P&L and return stay unavailable when funding cannot be verified. This is neither a time-weighted nor a money-weighted return, and it is separate from the four top summary metrics and the $3,000 starting-balance comparison. **1M and longer** use a validated baseline from the same daily equity series, rather than mixing old minute valuations with daily history. The baseline may precede the requested start by up to seven days or begin later when account history is shorter; partial coverage and the actual calculation dates remain explicit. Selecting 1Y or 5Y for a younger account shows only its available funded account lifetime, never invented years of history. Missing history, stale observations and unavailable values are labeled rather than replaced with zero.

Real Alpaca IEX bar closes supply the stock-price charts within those same trailing windows. Short ranges use the official regular-session calendar; longer ranges use dated daily, weekly or monthly observations. Incomplete bars are excluded. Charts are split/spin-off adjusted, omit cash-dividend adjustment, may have gaps, and never append an invented current-price point. A selected range's percentage is first-to-last observed **stock-price change**, separate from account performance and the holding's P&L. Missing or partial history stays explicit.

Only the expanded holding view uses the locally bundled TradingView Lightweight Charts library: a dark chart with **Line / Candles**, a New York time axis, a price axis, optional volume pane, crosshair OHLC/volume inspection, touch/desktop zoom and pan, reset, and keyboard point inspection. The compact holdings sparklines remain unchanged. Candles require actual returned OHLC observations; missing bars are not invented, and missing volume is not zero. Fewer than two valid OHLC observations disables candles while preserving an available line chart. The library loads only for the expanded view, uses no TradingView market-data request, and is disposed when the view closes or changes. Required attribution and licenses are available at [Chart attribution](public/chart-attribution.html).

### What the holding chart overlays

Three independent buttons under the holding chart, **Price change** (on by default), **SPY** (off) and **Volume** (on), are remembered on the device. They work in any combination, in line and candle mode, on every range. Hiding volume gives its space to the price.

**Price change** draws, in price per share:

- **One dashed line per buy lot.** A lot is one trading day's buys still held, at their quantity-weighted price; sells are applied first in, first out. Short positions use their short sales. Each line starts at the lot's date and is green if that lot is up, red if it is down (inverted for shorts). A numbered point marks each lot, in date order. With more than six lots, the six largest by shares are drawn.
- **Now line** and tags on the right axis: each lot's price with its own percentage change, and the current price marked `now`. Tags are spread so they do not overlap.
- **Gain badge:** the combined unrealized dollars over all lots, with no percentage.
- **Buy-date line** with a `Bought`/`Shorted` tag at the first lot, and a **tint** from there between the price and the highest-priced lot (the lowest for a short), the worst case.
- **H** and **L** markers for the highest and lowest price since the first lot (wicks for candles, closes for the line). Tap one to read the date and distance under the chart; tap again to hide it.

With SPY on as well, the chart uses the percent scale and the lot levels are placed with the same base as the price series. A level outside the price range is pinned to the edge with a sparser dash.

The lots come from `GET /api/holdings/{symbol}/opened`, which reads Alpaca fill activities (at most 1,000 fills) and bars, with no D1 reads and no writes to Alpaca. If the fills cannot account for the quantity held (older history, or a share split), a single lot at the average entry price is shown with no date, no buy-date line is drawn, and the tint and markers cover the whole chart. The fallback drawing used when the chart library cannot load shows only the lot lines, the now line and price tags.

### Scrolling back through a holding's history

Drag or zoom the holding chart toward its left edge and older bars load for the same symbol and bar size, on every range, with volume and SPY. What you are looking at stays put, one request runs at a time, and pages are kept for the session (up to 5,000 bars). At the start of the symbol's history the left edge stops. Pages come from `GET /api/holdings/{symbol}/bars?range=&before=`, which makes only read-only Alpaca market-data GETs and records nothing in D1. With SPY on, both lines show percent change from the start of the chosen range, so loading older bars never re-bases them. The account chart does not scroll: it always runs from its first observation to its latest.

Charts are drawn with [TradingView Lightweight Charts](https://www.tradingview.com/). The logo on the chart is turned off; the required attribution is the "Charts by TradingView" link and notice in the app footer.

Expanded holdings also show per-share prices, bounded dividend activity, related news and recent saved evaluations. Dividend history queries at most 200 DIV activities across a 365-day **activity-creation** window, filters the requested symbol and excludes explicitly pending or canceled records. It is not lifetime dividend income or future yield. News excludes the latest 15 minutes and may be delayed longer. Recent evaluations show a dated private portfolio snapshot and up to five saved Claude proposals; the app does not invent a stored reason for every hold decision. Sell refreshes current available shares into a manual ticket; it neither chooses a limit nor sends an order.

## Approval, risk and transition limits

- Only authenticated **Approve & send to Alpaca** with the exact saved hash may attempt that order. Fractional quantities retain their approved decimal precision. A resting card additionally sends the expiry shown in its own editable control, so an approval can never bind a life the owner was not looking at.
- Claude receives sanitized cash, holdings and requested quotes after the separate owner opt-in. It can prepare pending review cards; it cannot activate, approve, submit, cancel or replace orders.
- The 1× configuration does not convert the brokerage account to a cash account. The app bounds purchases by reported cash and non-margin buying capacity with a buffer, prohibits borrowing, permits shorts only under the [owner-activated short rules](#short-selling-owner-activated-capped-and-always-stopped), and preserves applicable broker restrictions. Reported capacity is not independent proof of settlement.
- Options, crypto and unclassified assets cannot be ordered through the app. Account/day-trading restrictions remain enforced; there is no bypass.
- The durable account-wide claim allows one active discretionary **same-session** order, plus up to five open **resting** orders. UNKNOWN retains reservations and uses lookup-only reconciliation, without automatic POST retries. Reloading never resumes an approved trade. Acknowledgment is not a fill.
- Dispatch stays serialized regardless: entering submission requires that no other order of either kind is in flight.

New buys obey 90% gross exposure, 35% per name and 50% per sector ceilings. Since 2026-12-18, swing longs are also capped at 50% of equity (`swingLongPercent`), the pair sleeve at 30% gross across both legs (`pairSleevePercent`), and the 90% gross cap includes pair longs as a backstop. Shorts stay within 20%. Covered sells can reduce pre-existing excess exposure, but still require verified assets, available shares and all pacing checks. Any open order reserves its symbol; that symbol cannot receive another app order until the order resolves.

Daily gross turnover is capped at **150% of reference equity**, with no per-order cap. A same-day round trip spends the allowance twice, once entering and once exiting, so 50% was a cap on day trading rather than pacing for it. A consequence worth knowing: with a 35% per-name cap and a 90% gross cap, entries alone can no longer exhaust the allowance — only round trips can. The whole allowance is available from the 9:45 Eastern start until 15 minutes before the official close (cards until 15:45 Eastern); there is no intraday ramp. Orders cannot submit outside that window. There is no timed delay between approvals. Sales and purchases both consume turnover. The separate per-name, sector, cash and exposure limits still apply, and on a fresh day the 35% per-name cap binds before the daily allowance does — no single order can exhaust it. Neither model selection nor these controls promises profit or index outperformance.

Turnover was raised from 20% to 50% on November 25, 2026 and to 150% on November 26, at the owner's request, for short-horizon compounding. It is worth recording what the measurement showed: across the seven sessions to that date, 22 cards were blocked and exactly **one** was blocked by `TURNOVER_LIMIT`. Nine were refused `PRICE_MOVED`, four expired unapproved, four hit `WIDE_QUOTE` and three `STALE_DATA`. The cap was raised to remove a ceiling, not because the ceiling was what limited activity. Gross exposure went to 90% rather than higher on purpose: every point of gross is cash a resting buy cannot reserve.

### The daily D1 write budget, and the sweep that ate it

On December 7 and again on December 8 the account exhausted its free daily D1 write allowance at **16:07 ET**, after which every write failed until the midnight-UTC reset. Nothing was looping in the usual sense and traffic was normal. One statement was responsible.

When a scheduled research run succeeds, the watchdog marks *older* research slots as recovered — a one-time flip per slot. The statement carried no guard against rows already in that state, so every `*/3` cycle rewrote **every** older research receipt: 188 rows × 480 cycles = **90,240 writes/day**, 90% of the 100,000 free budget, for no change in value. A receipt from November 17 was still being written on December 8, 21 days later.

It also disabled its own cleanup. The 30-day prune deletes healthy observations by `last_attempt`, which is precisely the column the sweep reset to `now` on every pass — so no research row could ever age out, the table grew by ~9 rows a day without bound, and the per-cycle cost grew with it. Two days of exhaustion at the same clock time were the flat part of a curve that would have crossed the budget before the closing bell within three days.

The fix is one clause: **never write a row that already equals what the write would set it to** (`AND NOT (ok=1 AND code='OK' AND failures=0)`). That stops the writes and, because the timestamps stop moving, lets the existing prune bound the table on its own. Two smaller statements that rewrote `UNVERIFIED` over `UNVERIFIED` every cycle got the same treatment.

Verified in production: across 12 cron cycles after deploy, the November 17 receipt's `last_attempt` did not move. Mutation testing covers the whole predicate — dropping any one of the three conditions lets a stale failure count or a stuck code survive a recovery, and each of those is a separate test.

The general lesson for this codebase: an `UPDATE ... WHERE` over a table that grows with history is a per-cycle cost that grows with history. A guard that makes the write conditional on the value actually changing is not an optimisation here, it is what keeps the cost flat. **The symptom was visible a day before the first exhaustion** — a routine listing of `health_observations` returned 47KB — and was noted as odd without being chased.

### Health alerts

A health check that fails once and passes on the next cycle is not news. Migration 0022 stopped pushing recoveries; a problem still pushed on **every re-open**, and an intermittent fault re-opens constantly. `requests/research-protocol` reached generation 628 — roughly 314 cycles. The protection check reached 14 in eight days, three of them on the morning of November 26: a market holiday, nothing trading, and both protective stops healthy at the broker the whole time.

The watchdog already damps its own re-opens to once an hour, but `protection.mjs` bumps generation on every transition, so the damping now lives at the notification layer where it covers every writer:

- **A problem nobody has seen before still alerts on its first failed check.** An incident row exists once per component and subject, so this is the alert worth having.
- **A missed research slot still alerts immediately.** Its subject carries the run key, so every missed morning is a new incident, not a re-open — the 75-minute **Run now** window is not spent waiting.
- **A re-open must persist.** Three consecutive failed observations, the same bar `createBackupMonitor` has always used, before the same incident pushes again. A fault that flaps never reaches three; one that genuinely returns does, and says so once.
- **A sustained fault is announced once**, not every cycle.

Nothing is hidden. The health page and the status endpoint report a component as failing from its first failed observation, and `protectionReady` still blocks new buys immediately. Only the repeat push waits. One implementation note: `INSERT OR IGNORE` inside a trigger is overridden by the conflict policy of the statement that fired it, and both writers here are upserts, so the deduplication is an explicit `NOT EXISTS` guard rather than a conflict clause.

#### Every proposal was invisible for a day, and the cause was a copied number

On 2026-11-27 the desk showed `0 active` while a real PENDING ILMN exit sat in the journal, unexpired, and `/api/trade-intents` returned it correctly. The browser verifies the trading status before it will populate its inbox, and `validTrading()` hard-coded `dailyTurnoverPercent <= 120`. That limit was raised to **150** on 2026-11-26 for short-horizon compounding, so `validTrading` returned false, the branch that assigns `state.intents` never ran, and **every card disappeared** behind one generic "could not be verified" line.

`public/review-contract.js` opens by warning about exactly this: the same numbers were written twice, drifted on 2026-11-19, and silently hid valid cards. The 2026-11-26 change updated the server policy and the MCP schema cap and missed the third copy in the browser. The ceiling now lives in the shared contract with the rest of these values, and `tests/shared-contract.test.mjs` fails if either side moves past the other or if a literal comparison returns to `app.js`.

Two things made it expensive. `state.hiddenIntents` counts cards dropped by per-row validation but **is never displayed**, and a status that fails verification produces the same empty inbox as a genuinely empty one. A card that exists and cannot be seen should not look identical to no card.

#### A broker-moved stop blocked every buy for nine days

Alpaca holds NEE's reviewed GTC stop at **77.33**; the owner approved **77.96** — same order id, same `client_order_id`, full quantity, no `replaces` chain, and no `DIV` activity that would explain an adjustment. `observation()` refuses it, which is correct: an unapproved trigger must fail closed, and `protectionReady` then blocks new buys.

What was wrong is that both catch blocks flattened every cause to "uncertain", so the journal recorded `PROTECTION_LOOKUP_UNCERTAIN` for nine days — pointing at the network while the real answer was a changed trigger, with a health incident reaching 64 failures and sells passing while buys silently could not. The thrown code is kept now, on both the submit and reconcile paths, so this reads `PROTECTION_MISMATCH`.

**The mismatch itself is deliberately not auto-cleared.** Widening the tolerance cannot work: NEE sits 0.81% below its approved trigger and an existing test pins 1.05% as invalid, so no percentage band separates a corporate action from a wrong trigger. Accepting a trigger the owner never approved is not something the app should decide.

What *was* wrong is that **nobody could resolve it, including the owner.** The order could not be accepted, `cancelProtection` refused any child that was not `ACKNOWLEDGED`/`PARTIALLY_FILLED`, retirement is refused while a child is active, no replacement child is claimed for a range that already has one, and the shares stayed reserved so the position could not even be sold. A deadlock with no exit, behind a health alert that named the network.

Three changes open it, and none of them accept an unapproved trigger:

- **A cancelled, expired or rejected order that never sold is recorded as terminal whatever its trigger says.** It is not protection, so saying so is honest — and it is the only way such a child can leave `UNKNOWN`. A mismatched trigger is still refused on every live order and on any order that actually sold.
- **The owner may cancel a child sitting in `UNKNOWN` with reason `PROTECTION_MISMATCH`.** Cancelling only ever removes an order that does not match the approval, and it stays an explicit owner action with passkey, payload hash and a recorded operator action.
- **The desk renders that control, and opens it.** It previously appeared only for `ACKNOWLEDGED`/`PARTIALLY_FILLED` children, so the server-side permission alone would have left nothing to tap — and even once rendered it sat behind *two* collapsed `<details>`: "Protective stops and coverage", and the per-stop review inside it. The owner saw a summary line and nothing else, which is indistinguishable from the control not existing. Unresolved coverage and a stop awaiting a decision now expand themselves.

- **And tapping it now sends the request.** The render gate above was widened for a broker-moved stop; the click handler directly beneath it kept its own copy of the old state list and returned on it before calling the API. So the control appeared, the owner tapped it, and nothing happened — no request, no error, no operator action row. The owner cancelled the two *healthy* stops they were also shown that evening and the one that mattered silently did nothing, leaving NEE's unapproved stop live and every buy blocked for another day. Offering a control and acting on it are now one predicate, `cancellableProtection` in `public/review-contract.js`, used by the renderer, the handler and the worker; `tests/shared-contract.test.mjs` fails if either consumer hand-writes the rule again, and two `tests/ui-auth.test.mjs` cases fail if the handler stops sending. A tap that genuinely cannot proceed now says why instead of returning silently, and the fake DOM gained `closest` so the self-opening disclosure is exercised rather than merely shipped.

Cancelling still does **not** mark the position covered: `unresolvedProtection` stays 1 for a held, unprotected share, which is the existing deliberate invariant. Selling the position retires the range through `VERIFIED_FLAT_POSITION` and restores `protectionReady`.

#### A missed slot is retried, not abandoned

On 2026-11-27 the 09:00, 10:00 and 11:00 slots were each lost by a run that gave up about two minutes in, while the endpoint was healthy and the lease would have accepted a start for another hour. All seven prompts retry the direct `get_research_policy` call about every two minutes before reporting incomplete; the lease accepts a start to slot+75, which also leaves the **Run now** recovery window intact.

The window is **slot+70 for the 09:00 brief** and **slot+45 for the six intraday slots**. That asymmetry is deliberate. Three of the four 09:00 slots that have ever reached the server connected *late* — at slot+16, +31 and +33 — so for the morning a late in-session connection is the normal recovery rather than an anomaly, and on 2026-12-01 that run stopped at slot+45 with thirty minutes of lease still unused. The intraday prompts keep the shorter window because a failed slot that retries to slot+70 is still alive when the next slot's session dispatches, and two concurrent research sessions cost usage for a report that the next slot is about to produce anyway. A late morning brief is published with its lateness stated; it is no longer suppressed.

#### A holding row says whether it is protected, and a card says what is at stake

Protective coverage existed only inside a collapsed disclosure on the Settings
tab, so on the screen where the owner decides what to sell, an **unprotected
position looked exactly like a covered one**. Each row now carries its own
state — the stop it is covered by, `Part covered`, `No stop`, `Stop unknown` —
plus a `Shares reserved` chip when an open order holds part of the quantity.
Filter chips above the list isolate the exposed, the reserved and the losing
ones, with live counts, and a chip that would match nothing is not offered.

The review card stated a quantity, a limit and a stop, and left the
multiplication to the owner at the one moment they are least inclined to do it.
It now states the estimated cost or proceeds, the stop distance as a
percentage of the limit, and **the money at stake in dollars** — a percentage
is easy to wave through, a dollar figure is not. The figure says plainly that
it assumes the stop fills exactly at its trigger, which a market sell may not.
An exit pair already showed its reward:risk; it now also shows the gain at the
target and the **win rate the pair needs just to break even**, because a 2:1
pair still loses money below one win in three.

#### Today: the desk opens on what is waiting, not on a list

The desk's one time-critical object is a review card with a **one-hour life**,
and it used to sit behind a tab while the app opened on a list of holdings. A
`Today` tab now leads, and it is built entirely from state the desk already
loads, so it can never be fresher or staler than the tab beside it and it
fetches nothing of its own.

It carries the portfolio value, and **Needs you**: every pending decision
first, then the things that already happened and that the desk previously
showed only if you went looking — an order refused before it was sent (with the
server's own reason), a protective stop that sold without asking, positions
with no complete stop, an account-wide block quoting the server's
`blockReasons` rather than a generic line, and unresolved operational
incidents. Each one carries the control that reaches the thing it is about.

Two routing changes came with it. A `?trade=` deep link, which arrives from a
push about one specific card, now opens the **Proposals** tab instead of
falling through to the default and landing the owner on a list. And the history
loaders, which were gated to `activeTab==='holdings'`, now also run on Today;
the gate's purpose is to stay idle on Settings and Research, not to be
holdings-only.

The tab strip's column count was written in by hand as `repeat(4,…)`, so adding
a fifth destination pushed Research onto a second row on desktop and wrapped
"Status & Alerts" onto two lines on a phone. It is auto-column now, and a
non-wrapping scroll row below 600px, so the next destination cannot break it.

#### One palette, and small print you can actually read

`style.css` carried **two `:root` blocks** — a light one at the top and a dark
one 20 lines later that overrode it — so every colour had two answers and the
file read as a light theme wearing a dark coat. The dark values are now the
only values, declared once at the top, and nothing redeclares them.

The font stack stays system-first deliberately. `-apple-system` resolves to SF
Pro on the iPhone and Mac this desk is actually used on, which beats shipping a
webfont that costs a round trip and fails offline in the installed app.

The bigger problem was size. The desk put its disclaimers, timestamps, axis
labels and per-holding value captions at **10px and 9px grey on near-black** —
hard to read on a phone at arm's length, marginal for contrast, and it gave the
caveats the same visual weight as the numbers they qualify. Nothing was
removed; the small print is simply legible now, and the figures keep the size
advantage. Numeric cells are tabular-aligned, and the mobile sell control went
from 36px to the 44px touch minimum.

One real mobile defect went with it: the order ticket stayed two-column down to
360px, so on a 375px phone every label wrapped — "Protective stop for a buy
(USD)" took three lines — and each input sat in half a screen. It is one column
from 460px down, with a full-width action.

#### A declared overrun must not cost the whole slot

On 2026-12-01 the 13:00 slot ran **six web searches against a budget of five**,
declared the true count, and the server refused the report with HTTP 400. The
run ended `TOOL_LIMIT`: no report, no holdings review, no cards.

The refusal protected nothing. Web search is a **built-in tool this server
cannot gate** — the model spends the searches and only then declares the total,
so the budget check fires long after the spend. All it could do was throw away
the research those searches had already bought. And because a smaller number
would have sailed through, the rule paid better for under-reporting than for the
truth, inside a system whose entire premise is honest evidence.

So the model-declared counters (`searches`, `sourceOpens`, `unavailableSources`)
are no longer fatal. Shape and plausibility are still enforced, an overrun is
recorded as `coverage.overBudget` and surfaced on the run receipt, and the
budget stays where it can actually act: in the prompts. The **admitted** tool
counts — `market`, `context`, `proposal` — are gated *before* the spend by
`createResearchRunGuard`, and those stay hard.

The overrun itself came from delegation: the run spawned sub-agents that each
searched, so the count ran past the budget before the model could see it. Both
prompt templates now forbid delegating search and require the true count to be
declared rather than shrunk to fit.

The same reasoning then applied to the boundary above it. `coverageSchema` in
`src/research-mcp.mjs` bounded `searches` at 6 — one over the budget of five —
so an overrun of two was still refused there, before any server rule ran. Those
bounds now sit at the outer edge of a plausible run (50) rather than one past
the budget, and `coverage.sources` is bounded by `RESEARCH_LIMITS.sources`, the
limit storage and the browser's own report check already accept. A source
count over the per-run budget is recorded like a search overrun; the
consistency rule stays hard, because you cannot have accessed more sources than
you opened.

That change edits a tool's input schema, **which resets that tool's connector
permission to "Needs approval" and breaks every unattended run until the owner
re-grants it**. It was therefore deployed deliberately between two slots, not
quietly mid-session, and `create_research_draft` and `complete_research_run`
both had to be set back to Always allow before the next run.

#### An approved card must repaint when the broker answers, not when the refresh does

`perform()` wrapped every owner action, and its `finally` block ran `await load()`
*before* anything repainted. `load()` is a serial `/api/auth/status` round trip
followed by the slowest of five parallel reads — and one of those,
`/api/broker`, calls Alpaca. So after an approval the order had already been
sent while the card still read **"Awaiting your approval"** beside a greyed-out
button that still said **"Approve & send to Alpaca"**, for a second or more. The
decision response is server-verified and is written into `state` by the action
itself, so none of that wait was needed to show it.

The repaint now happens on the response and the refresh runs after it. `load()`
sets `state.loading` synchronously, so controls stay disabled across the gap and
nothing becomes clickable early. A failure message is still raised *after*
`load()`, because `load()` clears the error banner when its own reads succeed.

The one wait that cannot be removed is the decision POST itself, which submits a
live order. That one now says so: the button reads **"Sending to Alpaca…"** while
it is in flight, and clears the moment the broker answers.
`tests/ui-auth.test.mjs` holds `/api/auth/status` open after the decision
resolves and asserts the card has already changed, so a revert to
refresh-then-paint fails the suite.

#### The connector is lost on the first sessions of the day, not at random

This is the live known failure and it is **not in this repository**. The scheduled session starts with the Trade Review Research connector attached but its tools never registered, so every `get_research_policy` call answers *"No matching tools found"* — the request never reaches the Worker, which is why server health stays green throughout. The 09:00 run on 2026-12-01 reported the shape exactly: *"The only connected tools were Gmail, Drive, Calendar, Docs, memory and scheduling."* Every other connector loaded; this one did not.

It clusters at the open. Since 2026-11-17, slot 09:00 reached the server on 4 of 11 weekdays and slot 10:00 on 8 of 11, while slots 11:00–15:00 reached it on **44 of 46**. On 2026-12-01 the 09:00 and 10:00 sessions each exhausted their retry window — eleven attempts from 10:11 to 10:53 for the 10:00 slot — and the 11:00 session then connected on its first call.

Nothing on this side reproduces it. A direct probe of the hosted endpoint serves all nine tools over both protocol eras, the bearer check and `get_research_policy` both succeed, and the per-minute limiter is nowhere near its 120. Note that the limiter's 429 and the origin guard's 403 are both below the 500 threshold that `observeFailure` records, so a client-side refusal would be invisible in `health_observations` — they were ruled out by direct probe, not by the absence of an alert.

**Mitigation, not a fix:** a weekday **08:30 connector warm-up task** (Haiku 5.5) makes one `get_research_policy` call with *no* `scheduledHour`. Omitting it puts the call in the manual namespace, so the task cannot claim or consume the 09:00 slot, reads no account data, and creates no report, run or card. Whether warming the connector actually makes the following scheduled session register it is **the hypothesis under test, not an established fact** — judge it on whether slot 09:00's hit rate moves off 4-in-11.

#### The chronic `requests/research-protocol` fault was a false alarm

Damping the alert was the right fix for noise, but it treated a symptom. The underlying incident — generation **685** by November 27, the most-repeated incident in the system — was **this app misreading its own configuration**, and it never once cost a run.

This server is stateless, so it configures `maxSubscriptions: 0`. The connector client opens each session by probing the optional subscription capability with `subscriptions/listen`; the SDK checks `open.size >= maxSubscriptions`, which with a limit of zero is true on the first call, and answers **HTTP 200 with JSON-RPC `-32603 "Subscription limit reached"`**. That is the configured answer to an optional probe, not an outage. The envelope classifier counted every unrecognised JSON-RPC error as a backend failure, so each handshake opened an incident that the next real request resolved — which is also why the generation counter tracked *recoveries*.

Three things made it hard to see, and all three are worth remembering:

- **It is invisible to a shell probe.** `curl` and the SDK client do not send `subscriptions/listen`, so roughly 250 hand-made requests across six protocol versions and seven methods reproduced it zero times. Reproducing it needs the modern wire revision: a `Mcp-Method` header plus `_meta` carrying `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`, or the router answers `-32601` and never reaches the limit check.
- **It never appeared in a log.** The response is HTTP 200, and the diagnostic logging added on November 26 only fires at status ≥ 500. `401` and `403` are invisible for the same reason.
- **Its timing framed it as a run failure.** Eleven of fifteen surviving alerts fell at `:10`–`:15` past the hour because that is when sessions hand-shake, which looks exactly like a run breaking.

The fix is one guard: a `-32603` on a subscription method is the configured refusal of an optional capability and, like the optional SSE `GET` probe beside it, proves neither failure nor recovery. Genuine internal errors on real tool calls are still recorded, which the test asserts in the same case.

### Day trades and the intraday margin rule

**There is no day-trade limit on this account, and the app does not impose one.** FINRA retired the pattern-day-trader rule on **June 4, 2026**; Alpaca replaced it with its Intraday Margin Framework and removed `pattern_day_trader` and `daytrade_count` from the account object on July 6, 2026. Alpaca's documentation is explicit: *"The previous '4-trade limit' has been eliminated. You may enter and exit positions as frequently as you choose"*, and *"The 'pattern day trader' designation has been abolished."* The $25,000 equity minimum is gone with it.

A day-trade counter was briefly added to this repo on November 25, 2026 and removed the same day. It was built on pre-change knowledge; the missing `daytrade_count` field was read as evidence of a cash account when it was actually evidence that Alpaca had deleted the field. The guard would have refused trades for a rule that no longer exists.

What replaced it is an **intraday margin deficit**, which arises only from a debit balance or a short position. Buys never create a debit, and since 2026-12-15 shorts are possible but [capped at 20% of equity](#short-selling-owner-activated-capped-and-always-stopped), far inside 2× margin. Before that, this profile permitted neither: purchases are bounded by reported cash and non-margin buying capacity with a buffer, borrowing is prohibited, and `no_shorting` is enforced. The new rule is therefore satisfied by constraints that already existed, and nothing further was added for it.

The account is a **margin account held at 1×** — Alpaca reports `admin_configurations.max_margin_multiplier: "4"` with the user configuration pinned to `"1"`. It is not a cash account, so settlement and good-faith violations do not apply either; a margin account may trade with unsettled proceeds.

The scheduled prompts state all of this explicitly, because the models running those tasks were trained before the rule changed and would otherwise refuse same-session round trips they are free to make. Round trips remain legal, but since 2026-12-18 the prompts no longer make them.

### Today's session data (intraday style retired 2026-12-18)

**Added 2026-12-15 at the owner's request ("a little more aggressive and day trading like").** Until then a "day trade" was judged on yesterday's close: `get_market_data` and the private holdings review returned only completed daily bars, and the prompts forbade inventing VWAP or intraday figures, so a run could not see what a stock was doing that hour.

Both now carry a `today` block per symbol from **one** Alpaca `/v2/stocks/snapshots` request (IEX feed): today's open, high, low, last, VWAP and IEX volume, change versus the previous close, from the open, position in today's range (0 = low, 100 = high), and the change minus SPY's. It is IEX-only, not consolidated. Before the first trade the provider's daily bar is still yesterday's; that is reported as `SESSION_NOT_STARTED` and never passed off as today. A bar that cannot be real (last outside the day's range, high below low), a payload naming an unrequested symbol, or a provider failure leaves `today` unavailable **without failing the read**. An unreadable block on one holding does not fail the holdings review either. The extra request keeps each tool call inside Cloudflare's 50-subrequest budget, which `tests/mcp-query-budget.test.mjs` measures.

On 2026-12-15 the hourly prompts gained an `INTRADAY STYLE:` rule for same-day entries, exits and flattening at 15:00. **That rule was retired on 2026-12-18 with day trading.** The prompts no longer enter or exit on the same day for an intraday thesis. The `today` block stays available as timing evidence for swing entries, and it is the only use of session data in the current prompts.

No limit was raised on 2026-12-15; the 150% daily turnover cap already allowed several round trips. The 09:00 brief is premarket and unchanged.

### Stranded tiny positions

The dust allowance that lets a sub-$60 full exit cross a wider spread is now bounded twice and must satisfy both bounds: a percentage ceiling (25%) that still refuses a broken book, and an absolute ceiling on what crossing costs against the midpoint ($4). The percentage alone was the wrong instrument — an ILMN stub of 0.1747 shares quoted 191.79/212.76 on November 25, a 10.4% spread the old 8% cap refused, although crossing it costs $1.83 on a $33 position.

### Positions stranded by a listing move

An issuer can move its primary listing while the shares are held, and then the broker reports an exchange the policy has never heard of for a name that was eligible when it was bought. **CFR** did exactly that — NYSE through November 11, 2026, TXSE from November 12 — and the held 0.3033 shares became unsellable here on November 30 with every other check passing: active, tradable, `us_equity`, in the verified policy, shares fully available, and even the 5.02% spread covered by the dust allowance above. The review gate refused it `ASSET_UNAVAILABLE` on the venue alone. That matters more than it sounds, because the owner holds the API key but not the Alpaca login, so this desk is the only route to the account.

The venue list now lives once, as `LIVE_POLICY.listedExchanges`, and records TXSE — an SEC-registered national securities exchange. It records a venue that now exists; it relaxes no limit, and an unrecorded venue is still refused.

**The holdings view checks it too.** It previously tested policy membership and asset class but never the venue, so a moved listing rendered an **enabled Sell button whose request could only ever fail** — the same render-gate/act-gate split as the dead cancel button, in a new place. A blocked holding now reports `UNSUPPORTED_EXCHANGE` as its own reason, distinct from `UNSUPPORTED_ASSET`, so the desk can say which thing is wrong. `tests/live-risk.test.mjs` fails if either module keeps its own copy of the list, and `tests/position-valuation.test.mjs` fails if the two gates ever disagree about a venue. Both were mutation-checked.

### A correct refusal must not lock the account

A refusal raised before the one permitted broker POST cannot have left an order behind, so it is recorded as `not_submitted` rather than as a missing order. Which refusals count is decided from the **reason**, deliberately: a null dispatch timestamp is not proof on its own, because legacy rows predate that column and a generic `BROKER_REJECTED` means the POST did happen. That makes the list's completeness load-bearing — and it was incomplete.

It held five quote codes, and the browser's copy only three, against the thirty-five `src/live-risk.mjs` can raise. So CFR's exit, correctly refused `ASSET_UNAVAILABLE` on November 30, was read as a genuine `ORDER_NOT_FOUND` and recorded as a discrepancy. **One such row blocks every new proposal on the account**, and the acknowledge control is gated on the same list, so there was no owner exit from it either. A correct refusal produced a deadlock.

`PREFLIGHT_REJECTIONS` now lives once in `public/review-contract.js` and carries every code that validator raises. `tests/shared-contract.test.mjs` **reads `src/live-risk.mjs` and fails if it can raise a code the list has not got**, so the list cannot fall behind a new check again. The reason requirement is unchanged, and the tests that pin `BROKER_REJECTED` and every trace of a dispatch or fill as unresolved still pass untouched.

**The button said none of this.** `createTrade` opened with a bare `return` when trading was blocked, so "Review trade" did nothing at all — no request, no message, on every symbol — while the reason sat on another tab. It now names the server's own `blockReasons` and confirms the ticket was kept. That is the third control found refusing in silence, after the cancel button and the dead stop; anything rendered must either act or say why it cannot.

### Exit pairs (take-profit)

A reviewed buy may carry an optional `protection.takeProfitPrice` at least 1% above its limit. The attached exit then becomes a **one-cancels-other pair** at Alpaca — the same stop, plus a limit above the entry — and the broker cancels whichever leg does not fill. The position closes at the target or at the stop, on that session or a later one, **with no further research run, no further approval and no token spend**. That is what makes a day trade exit itself.

- **The stop is never the optional half.** Omitting `takeProfitPrice` leaves exactly the bare GTC stop that was always there, on the proven single-order path. Only a card whose owner approved a target takes the pair path at all.
- **Pairs are read nested.** When the stop leg executes, Alpaca cancels the take-profit parent, so the parent reports zero filled and the sale is visible only on the leg. Reading the parent alone would record a position as unsold that the broker had already sold.
- **Both legs reporting a sale is an oversell, and is surfaced rather than averaged away.** Alpaca documents that in a fast market both can fill before the cancellation lands.
- **Anything the observer cannot account for throws**, which sends the child to `UNKNOWN` and raises unresolved protection — visible, and blocking new buys — never a silent claim that a position is covered.
- A pair sits at the broker as a **sell limit** whose stop is a leg, so the foreign-order checks and the coverage summary both had to learn to recognise the journal's own pairs.
- Pairs attach only after a confirmed **whole-share** fill, so fractional buys cannot carry one.

**First exercised against a live broker on December 7, 2026 — and it failed closed, exactly where this section warned it would.** PG (1 share, stop $172.90, target $185.40) was the first real pair. The pair itself was placed and confirmed correctly; the *coverage read* was not. `reviewedProtectionCoverage` re-derives a child's state from the order list the desk already has, and `getOrders()` requests `nested:'false'`, so an OCO entry arrives carrying **no legs at all** — the stop half, the half that is the protection, is simply absent. `pairObservation` correctly refused to call that protection and threw `PROTECTION_UNRESOLVED`; the bare `catch` recorded `UNKNOWN`. So a pair the nested `reconcile()` had already confirmed was reported as a permanent coverage gap, `protectionReady` was pinned false, and **every buy was blocked** with an on-screen reason that named a missing stop which existed. It could not self-heal: that list will never contain the legs.

The third bullet above is what made this reachable — "anything the observer cannot account for throws" is right, but *unreadable* is not *absent*, and the two were being treated the same. Coverage now defers to the journal state that `reconcile()` maintains through its own nested read whenever the list cannot show a pair's legs. A pair missing from the list entirely, or one whose legs **are** present and wrong, still blocks; both have tests, so the fallback cannot widen into a blanket excuse.

Worth recording why no test caught it: every exit-pair test passed the **nested** shape, the one `reconcile()` sees. Production's coverage path passes the flat one. The feature therefore passed its whole suite and broke on first real use — the tests and production were never reading the same data. The repo's standing lesson from this is to fix the fixture to production's shape, not to add a test for the symptom.

Exits now attach the moment a fill is observed, at approval or at reconciliation, instead of waiting for the five-minute protection cron. The cron is unchanged and remains the fallback, so a failure there costs latency and never coverage. Five minutes bare is most of a day trade.

### Resting orders

A resting order is one GTC limit order the owner approves once and Alpaca then holds across sessions until it fills, the owner cancels it, or its approved expiry passes. It is reviewed, hashed and approved exactly like a same-session card; only its life at the broker differs.

- Claude proposes `timeInForce: "gtc"` with a `restUntil` instant. **The owner can edit that expiry on the card before approving**, and the approval record stores the value they chose, so the order is bound to the owner's decision rather than the model's proposal. The proposed value stays inside the hashed payload and is never rewritten.
- The ceiling is **10 days** from approval, enforced both in the service and by a database trigger.
- A resting limit must sit **away** from the current quote: a buy strictly below the bid, a sell strictly above the ask. An order that would fill on arrival is refused `RESTING_MARKETABLE`, because that is what a same-session card is for.
- Resting orders draw on a **separate 30% daily allowance**, charged to the Eastern day a fill actually lands on, and never consume same-session turnover. Open resting orders are charged against that allowance too, since the fill day is unknowable at approval.
- At most **five** may be open at once, so one bounded journal read always sees every one of them.
- Cash and shares are reserved by Alpaca for as long as the order is open, which is why a resting order does not occupy the single same-session slot. The risk validator recognizes the journal's own open orders and refuses any open order it cannot name.
- **Status & Alerts names the cash each open resting buy is holding**, with its limit, how far that limit sits from the current ask, and its expiry. Reporting only the cash that survived the reservation was actively misleading: on December 7 two resting buys approved on December 3 (SNOW 2 @ $272, CRM 1 @ $171, both 4-6% below market) held $715 of $742, and the desk reported `$14.67 available` with nothing to say where the rest had gone. A blocked buy read as a fault in the desk rather than as two of the owner's own orders sitting on the money. Open resting symbols are now priced alongside pending cards for the same reason: the distance from market is the only thing that separates a live bid from dead weight.

**What a resting order gives up:** there is no fresh quote check and no risk recheck at the moment it fills. A same-session order is validated against a live quote seconds before submission; a resting order can fill days later, on news nobody has read. The app withdraws it at the approved expiry through its 3-minute reconciliation cron, retrying until the broker confirms — but if those scheduled checks are down, the order stays live at Alpaca until they resume or the owner cancels it there. That is a real reduction in protection, not a wash, and the card says so.

The [one-time transition profile](docs/superpowers/plans/2026-11-18-one-time-transition.md), including a proposed **120% gross-turnover allowance**, was activated after the owner explicitly requested it on November 18. Its r2 revision removes timed spacing during the fixed transition window only; each exact order still requires approval. Its near-80% allocation objective retains a hard 80% maximum; whole-share rounding, protection, available cash and other constraints can leave the account below that target. Every eventual trade still requires its own exact owner approval.

## Freshness controls

A server-minted context receipt binds the account, policy, symbols and quote timestamps to a proposal. The proposal must be created within **two minutes** of capture. New proofs last **90 minutes from capture**, and new live tickets have a 90-minute review deadline (15, 30 and 60 minutes remain valid for saved rows): the earlier deadline applies. Older saved cards keep their original deadlines. Replays cannot refresh either timestamp. Manual tickets obtain context on the server.

Approval performs fresh coherent broker reads. Account/clock observations and quotes must meet the **10-second execution freshness bound**, with a final synchronous deadline check immediately before the sole submission call. Dispatch must also begin within 300 seconds of approval (pair leg 2 has 600 seconds from the parent approval). Fresh context does not establish the truth or current relevance of every narrative claim; source publication times remain claims unless independently retrieved.

The bounded market-data tool provides IEX observations, completed-session history and SPY comparisons, with compact output and raw bars only on request. A hosted check returned 60 completed bars in summary form without raw arrays; the market was closed and its quote was explicitly labeled stale, not tradable fresh evidence. Optional news excludes the latest 15 minutes and may be delayed longer. Missing, partial and unavailable data stay explicit. These data support research; no quantitative module independently chooses or executes trades.

## Research and operational monitoring

Seven weekday research times remain 09:00 and hourly 10:00–15:00 America/New_York, using **Opus 5.5 at 09:00** and **Sonnet 5.5 at 10:00–15:00**, with shorter prompts and compact tool results to reduce account usage. Morning guidance allows six searches/eight source opens and a report under 400 words, followed by the required private holdings pass. Hourly budgets are set out in the research budget section below, and the prompts and server issue the same numbers. These are task instructions, not hard provider token caps. At the last verified permission check, all nine Trade Review tools were set to Always allow; this does not grant order approval. **Changing a tool's input schema resets that tool's permission to "Needs approval" on the connector, and an unattended scheduled run has nobody to grant it.** On November 27 the connector was found with `get_trade_context` and `create_trade_proposal` reset this way — exactly the two tools whose schemas gained `takeProfitPrice`, `restUntil` and `timeInForce: gtc` and the raised turnover ceiling on November 25–26. No run had reached either tool since, because November 26's runs all exited early on `market_closed`, so the reset was latent rather than observed: the next healthy run would have produced a report and then no cards at all. After both were set back to Always allow, the 12:00 run on November 27 completed `report_created` with two `get_trade_context` calls and one card. **Any change to a tool's schema must be followed by re-checking that tool's permission** before the next scheduled slot. The previous seven-task save was verified enabled at 2026-11-18 00:48:36.724 UTC; the current release's schedule verification is recorded separately and must not be inferred from that earlier receipt. Research includes systematic private holdings review and active SELL/TRIM consideration alongside optional Caruso FOMO and explicitly labeled JNK credit context. The source-order repair requires a search-discovered, actually opened core source before optional indicators; guessed or reconstructed URLs are not valid evidence. The earlier 15:00 SOURCE_UNAVAILABLE failure remains immutable. Saved schedule receipts and manual diagnostics do not verify the next automatic run. See [the schedule record](integrations/claude-schedule.json).

The morning brief targets the 09:30 open. After saving its public report, the 09:00 task must privately review all returned holdings, assess supported exits/retentions and replacement ideas, and state current exposure and the gap toward an 80% allocation using actual account observations. This is a proposed allocation objective, not forced buying, authority to exceed the 80% ceiling or automatic liquidation of losing holdings. The 09:00 task creates **no trade cards**; the first scheduled possible card run remains **10:00**. Intraday research actively considers supported momentum and rebound setups; a fresh headline is not required. Exact eligible-symbol checks precede public research, and current account context still determines whether a proposal is permitted. Queues, tools and usage limits may delay runs. `start_research_run` and `complete_research_run` record started, failed, report-created, no-material-change and market-closed outcomes. Terminal retries keep original timestamps. A report-created completion must reference the real stored report for that same run key and satisfy its required private-review stage.

**Automatic holdings review — morning and hourly:** Each successful trading-day morning workflow and successful open-session hourly workflow first saves its public report, then calls `get_trade_context` with an empty symbol list for compact private Alpaca observations across the current holdings. Claude considers keeping, trimming or selling each returned holding; old ownership or a loss alone is not an exit rationale. Missing/partial rows stay explicit, and the snapshot is quantitative screening rather than a new company-news or fundamental review. Premarket completed-session observations can support the morning assessment, but cannot substitute for fresh execution evidence. No account information is sent to public searches, and public research stays closed after private access. During an eligible hourly run, the second context call covers at most three selected new or exit candidates with fresh order evidence when a supported candidate exists and no returned global blocker rules out every candidate; portfolio screening alone is not a reason to skip that call. The shared three-card maximum is unchanged. A private snapshot source may support only an eligible held-symbol sell/trim, never a buy or public report. A completed pass can produce zero cards and completes with its saved `report_created` receipt. No extra Opus run, schedule frequency or public search budget is introduced. Migration 0019 stores the private snapshots. The [original hourly-review plan](docs/superpowers/plans/2026-11-17-automatic-holdings-review.md) records the earlier scope; this release extends the required private pass to 09:00 without enabling morning trade cards. A saved schedule or passing test does not prove the next automatic pass ran.

The Cloudflare watchdog runs every minute, checking broker health, in-session quotes, lookup-only reconciliation, research deadlines, cron age and push attempts. Official broker calendars govern holidays and early closes. A missing start is due ten minutes after its scheduled slot; a started run must complete by 09:25 for the morning brief or 15 minutes after an hourly slot. Explicit failures are reported immediately. Checks do not retroactively declare missed runs before monitoring installation. A later verified run restores service health without inventing receipts for earlier missed slots.

The independent Oracle backup checks primary liveness and heartbeat age and can send generic private alerts if Cloudflare fails. It receives only a scoped monitor credential and push material, with no brokerage credentials or order capabilities. Oracle runs under a separate user on Node 22.23.5; its enabled timer, successful check and heartbeat are verified, and that user cannot read the legacy broker environment. A direct generic Oracle test was accepted by the push provider (1 accepted, 0 failed, 0 removed), and the user explicitly confirmed its arrival on the phone. No outage was forced; this confirms that test’s independent delivery path, not every future alert or a full outage drill. Both monitor implementations deduplicate failure/recovery transitions and persist retry timing. Push-provider acceptance is **not confirmed phone delivery**; no-subscriber and failed-send states remain visible. Monitoring cannot guarantee uptime, delivery or zero losses.

Creation receipts prevent duplicate reports/cards on exact retries. Database triggers queue report and card notifications atomically with their saved records; the durable outbox retries eligible events and prioritizes the earliest expiry. Queued or push-provider-accepted does not prove device delivery, and an event can expire before successful delivery. Check the inbox if an alert is absent.


### Multiple review candidates and operational alerts

The local Claude instructions now target at least three distinct, supported proposals per trading day, prioritizing justified holdings sells/trims and replacements. Each hourly run still allows at most three cards. This is an activity objective, not a forced minimum or a promise of three executions. Daily progress counts only observed durable receipts; without them the daily count stays unknown. One current opened primary source plus returned price data can suffice when they support the actual claims; invented probability, fresh-headline or indicator-alignment gates must not suppress otherwise supported candidates. Supported counterevidence still matters. Zero-card completions identify the actual candidate reasons and returned capacity in the private completion; they must distinguish model judgments from server blockers. All seven live weekday schedule prompts were saved and read back on November 18 at about 10:25 Eastern. This confirms their saved instructions, not the next scheduled execution. The 09:00 task can research candidates but creates no cards. Each card still needs its own exact approval from the signed-in owner on a phone or Mac. Pending candidates do not reserve cash and must be sized against the same combined budget, without assuming a prospective sale will fund a buy. Cards expire at the earlier saved ticket/context deadline (90 minutes for new cards); three simultaneous candidates are review options, not three promised fills.

There is no one-order-per-hour server cap. More than one order can submit within an hour when the prior order is terminal, the approval interval has elapsed and fresh evidence, cash and turnover permit it. The numbers that were once given here (an 11-minute approval guard, a 20% turnover allowance and a gradual 5% release) are superseded: the approval window is now 300 seconds and the daily gross-turnover allowance is 150%, with no timed release. A synthetic regression verifies two separately approved orders 11 minutes apart; it is not evidence of real fills or profitability.

Research uses a practical evidence standard: a sourced rationale and a plausible failure condition can support a review card without a fresh headline or exhaustive valuation work. Optional source gaps must be disclosed and appear in the research inbox; they do not license invented facts or a no-change success. New buys require whole shares. A reviewed protective stop is required only while automatic protection is on (see the unhedged section above). Each card needs explicit owner approval from a signed-in phone or Mac and fresh broker validation. More activity does not establish better returns.

Operational pushes now identify an allowlisted component without revealing account values, tickers or raw diagnostics. Internal trade-tool failures and partial market-data provider failures reach the watchdog; recovery must match the affected operation/data coverage. Routine closed-market staleness, empty news and short IPO history do not create false provider-outage alerts. Cloudflare checks every minute and Oracle independently checks the primary service, notifying after three consecutive failed checks and on recovery. This cannot guarantee a notification during simultaneous monitor/push-provider outages or while the phone is offline.


## Authentication and private material

The enrolled owner passkey verifies a server challenge, expected HTTPS origin/relying party, signature and user verification. Challenges expire after five minutes and are consumed atomically. Sessions expire after 24 hours, store only token hashes and use `HttpOnly`, `Secure`, `SameSite=Strict`, `__Host-` cookies. No deployed auth bypass, email-OTP path or self-service passkey replacement exists.

Passkey option requests and pending challenges are limited. The deployed `CF-Connecting-IP` source is hashed; arbitrary forwarded headers are not trusted. These limits bound admitted work, not all denial-of-service traffic. Do not clear the owner credential or rotate setup material casually.

Private `.local/` setup files are gitignored and outside `public/`. Never publish setup codes, connector bearers, keys or private setup pages. The existing owner signs in rather than enrolling again. Human APIs never expose push credentials. The dedicated server-only monitor endpoint may provide subscriptions and validated VAPID cache to the explicitly authorized backup; its token has no human account or trade rights.

## Local verification

Use Node 22+; development used Node 26.3.0:

```sh
npm ci --ignore-scripts
npm test
npm run test:runtime
node tests/watchdog-runtime.mjs
```

Runtime checks package the Worker with Wrangler dry-run and isolated D1, real cryptographic passkey fixtures and native workerd fetch. Every external request is intercepted; settings writes, accepted orders and fills are synthetic. The watchdog runtime fixture prohibits all broker writes and unknown outbound destinations. None establishes live execution or actual phone delivery.

`npm run preview` is a loopback-only visual fixture with synthetic identity and in-memory state. It does not validate hosted authentication, push or trading. Do not expose it through a tunnel; the deployed Worker has no preview identity.

## Deployment

Preserve the production origin, which is also the passkey relying party. Verify the selected Cloudflare account and apply migrations in order. Migrations run from `0001_review.sql` through `0019_portfolio_reviews.sql`; 0018 preserves existing proofs and allows new 60-minute receipts, while 0019 stores immutable account-bound private portfolio reviews and preserves the completion contract of older in-flight research runs. Future deployments must still check for pending migrations.

```sh
npx wrangler d1 migrations list trade-review --remote
npx wrangler d1 migrations apply trade-review --remote
npm run deploy
```

Deployment preflight does not prove migration state, owner authentication, delivery or capacity. Record the deployed version, hosted asset hashes, signed-out API protection, private-file exclusion, MCP discovery and read-only context checks separately from phone receipt. Never place a real order as a deployment test.

Workers/D1 free-tier allowances are finite; exhausted CPU, requests or database limits can stop service. Multiple database operations may occur per request. No paid upgrade or data subscription is part of this setup. Check current [Workers limits](https://developers.cloudflare.com/workers/platform/pricing/) and [D1 limits](https://developers.cloudflare.com/d1/platform/pricing/).

## References

- [Current release verification](VERIFICATION-2026-11-18.md), [phone workflow](MORNING-SETUP.md) and [integration evidence](INTEGRATION-CHECK.md)
- [Cutover and watchdog plan](../docs/superpowers/plans/2026-11-16-cloud-cutover-watchdogs.md)
- [WebKit Home Screen Web Push](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)
- [Apple push requirements](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers)
- [SimpleWebAuthn server documentation](https://simplewebauthn.dev/docs/packages/server)

Caruso FOMO breadth and explicitly labeled JNK high-yield credit context were saved and read back in all seven Claude schedules on November 17. FOMO is the percentage of index constituents above their own five-day average (NCFD / S5FD); the public [creator description](https://www.tradingview.com/script/BeW9EnQX-FOMO-Indicator-of-Stocks-Above-5-Day-Avg/) is a method reference, not a current observation. [Caruso's JNK article](https://content.cmtassociation.org/a/jnk-confirms-risk-on) discusses its 20-day EMA direction. A separate product formally named "Junk Index" was not verified. Prompts require dated readings, honest unavailable-source counts and the existing search budgets, with no invented breadth from the three candidates or EMA from compact returns. No current indicator reading or profitability improvement has been established.

## The briefs were thin because searches ran out, not words

The hourly research briefs were arriving with two to four sources and no company
filings. The obvious suspect was the word limit, and the obvious second suspect
was the packaged skill, which still states an hourly budget of 200 words/three
sources/two searches/three opens. Neither was the cause. The task prompt ends its
TOOLS line with "this profile/budget prevails" and carried the real budget all
along; the declared coverage counts say what actually happened:

| run | searches /5 | opens /6 | sources /5 |
|---|---|---|---|
| Dec 15 T15 | 2 | 2 | 2 |
| Dec 15 T14 | 3 | 3 | 3 |
| Dec 14 T20 | 4 | 3 | 3 |
| Dec 14 T19 | **5** | 4 | 4 |
| Dec 14 T18 | **5** | 4 | 4 |
| Dec 14 T17 | **5** | 4 | 3 |
| Dec 14 T16 | **5** | 3 | 3 |
| Dec 14 T15 | **5** | 3 | 3 |
| Dec 14 T14 | 3 | **6** | **5** |

**Searches hit the cap in five of nine runs; opens never got past four of six.**
The runs were spending their whole allowance *locating* evidence and finishing
with budget to *read* it unspent. The morning run bound somewhere else entirely:
three of six searches, but five of five sources.

So each side moved on the constraint that was actually binding. Hourly goes to 8
searches/10 opens/7 sources/400 words; the morning run keeps its searches and
opens and gains sources, 5 to 7. The prompts say the same numbers the server
issues, because a budget that exists in two places can disagree, and it already
had: raising one alone either flags every obeying run `overBudget` or leaves the
new room unused because nobody told the run it was there. A test now starts a
real lease per hour and compares the issued limits against the numbers parsed out
of each prompt file, so the two cannot drift apart silently again.

One line of instruction went with it, because a bigger budget does not by itself
change where the budget goes: *"Opens are the evidence; searches only locate it.
Do not finish with opens unspent."*

The packaged skill keeps its stale numbers on purpose. It is byte-pinned in
`ARCHIVE_MANIFEST.json` to the copy published on claude.ai, so editing it here
would make the repo describe an install that does not exist. The discrepancy is
written down in `integrations/tradermonty/README.md` instead.

Five planted regressions hold it: the server reverting its search budget, the
server reverting the source cap, a prompt drifting above what the server issues,
the spend-opens instruction being dropped, and an honest overrun silently
ceasing to be recorded.

## A stop Trade Review never placed can now be cancelled by the owner

ARCC carried a trailing stop set up outside the app. It reserved both whole
shares, so the holding could not be sold, and because the journal had never
seen the order, no control anywhere in Trade Review could cancel it. The owner
had no Alpaca dashboard access either, so the position was frozen.

A holding's own screen now lists **"Stop not placed by Trade Review"** with the
order's type, reserved shares, trigger or trail, and high-water mark, and a
**Cancel this broker stop** button behind a confirmation. The new owner-only
route `POST /api/trading/cancel-broker-stop {symbol, brokerOrderId}` re-reads
everything live at the moment of the tap and cancels only when all of these hold:

- the symbol is currently held;
- the order is a working sell-side `stop`, `stop_limit` or `trailing_stop`;
- it is a **standalone** order. One leg of a one-cancels-other exit pair (VZ's,
  for instance) carries the broker's own leg id rather than ours, so it would
  otherwise look foreign, and cancelling it would cancel its sibling too.
  Exit pairs keep their reviewed path;
- its client order id appears in **neither** `trade_protective_orders` nor
  `trade_intents`. The app writes every order to the journal under its client
  id before dispatch, so an absent id is an order this app cannot have sent. A
  stop the app placed is refused with `REVIEWED_STOP`. Both columns are UNIQUE,
  so each probe reads at most one row.

Cancelling removes an order and places nothing; a sale still needs its own
approved card. Each cancel is recorded in `trade_operator_actions` as
`cancel_broker_stop` and confirmed from the broker's own order status, not from
the DELETE response. A tap re-sends the cancel while the order is still
verified working, because no reconciler watches an order the journal does not
know: the tap is the only retry. The detail page reports `brokerStops: null`
("could not be checked") when the order read fails, never an empty list, which
would claim nothing is reserving the shares.

Fourteen planted regressions were caught: exit-pair legs treated as standalone,
the journal check skipped, other symbols' stops listed, a failed read shown as
"none", the cancel sent with the read-only client, an unheld symbol accepted,
confirmation taken from the DELETE, the audit row not written, the route
accepting extra fields, the stop never rendered, a malformed stop accepted, the
cancel sent without asking, "could not check" shown as nothing, and a response
without the field hiding the whole page.

## Short selling: owner-activated, capped, and always stopped

**Added 2026-12-15 at the owner's request.** Until now three separate places refused a short: the card format had only `buy` and `sell`, the review gate rejected any account with a short position, and the broker configuration was pinned to `no_shorting: true`. All three now admit a short, under four rules the owner chose:

| Decision | Rule |
|---|---|
| Who switches it on | Only the owner's **Enable shorting** tap. It writes Alpaca's `max_margin_multiplier: "2"` and `no_shorting: false` (Alpaca allows shorting only on a margin account with at least $2,000 equity), then requires Alpaca to report `shorting_enabled: true`. If it does not, the account is put straight back to cash-only. A 2× account that nobody activated here is still refused. **Turn shorting off** is the existing cash-only tap. |
| Short risk | **Every short must carry a buy-stop**, even though longs run unhedged. The stop is at least 2% above the entry and above the ask, GTC, no take-profit. The app places it as soon as the short fills. A short's worst case has no floor, which is why the owner's unhedged decision does not apply to it. |
| Size | The **whole short book stays within 20% of equity**, and no new short opens below **$2,100** equity: a cushion over Alpaca's $2,000 floor, below which margin switches off with the short still open. |
| Margin | **Buys still spend only cash.** Short-sale proceeds land in cash but are owed back, so a buy is bounded by cash minus the short book. The 2× multiplier exists to back shorts and nothing else. |

**Other rules the gate enforces** (`src/live-risk.mjs`):
- Shorts are **easy-to-borrow only** (`shortable && easy_to_borrow`). A hard-to-borrow name needs 100-share locates and a daily fee, and can be recalled.
- They are **whole shares and same-session only**. A short must be marketable at the bid.
- There is **no short against a long**, and **no buy of a symbol held short**. A **cover** closes a short.
- A new short is refused while **any earlier short's stop is unconfirmed**. This is judged separately from the long coverage that the unhedged choice leaves unresolved.
- A **cover** must be on a held short, for at most the shares its stop does not already reserve, and marketable at the ask. Covers are allowed on a closing-only account.
- A working buy-stop counts as protection **only over a symbol held short, and only once shorting is active**. Anywhere else it would be an unreviewed order buying into strength, and it stays `EXTERNAL_ORDER`.

**How it is wired:**
- The two new card sides map to broker sides at the single dispatch point: `short` goes out as `sell` and `cover` as `buy`.
- The short's stop reuses the existing protective journal. The child's side is **derived from its parent card**, never stored, so the two cannot disagree. Migration `0030` widens the database claim trigger to accept a `short` parent under the same exact-fill and exact-trigger rules.
- In the app, a short holding shows **Cover** instead of Sell. Cards read "Short" and "Cover", and a short card states plainly that the loss has no ceiling.
- The hourly research prompts gained a `SHORTS:` rule. Their protection line now starts with the unhedged rule, which fixes a contradiction found along the way: the tool told runs "no stops on buys" while the prompt still said every buy needed one.
- The research portfolio review accepts a negative quantity. Before, one open short would have failed the whole review.

**Found along the way:** the guard that keeps the pre-dispatch refusal list complete matched at most one comma before the code. So `INSUFFICIENT_CASH` (behind `Math.min(cash,…)`) and `TRANSITION_INVENTORY` had never been checked, and both were missing from `PREFLIGHT_REJECTIONS`. A buy refused for cash would have been audited as a missing broker order, the failure mode that once blocked every proposal. Production had no such row. Both codes and the guard are fixed.

**Verified:** 39 planted regressions, one per rule above, each caught by a test. One was missed at first: skipping the cash-only prerequisite slipped through because the test account failed a different check first. That test now isolates the rule. The native runtime smoke does not exercise shorts; they are covered by unit tests and planted regressions only.

**Fixed after activation:** the one-minute watchdog still demanded cash-only broker settings, so the owner's Enable shorting tap made the health page report `broker/configuration READINESS_BLOCKED` within three minutes. An open short would also have read as `ACCOUNT_BLOCKED`. Neither gated a proposal, since the order path already used the shorting-aware rule, but both raised false alarms. The watchdog now applies that same rule (`accountSetupAccepted` and `eligibleLiveAccount` with the owner's shorting activation), and a test pins all four combinations of activation and broker settings.

**Margin refused every order (fixed 2026-12-16):** right before the one broker POST the worker reads the account twice and refuses `ACCOUNT_CHANGED` if anything material moved in between. That comparison included `non_marginable_buying_power` and `short_market_value`. On a cash account they are static, but at the 2x multiplier Alpaca re-marks both with every price tick. Two live reads a third of a second apart disagreed 5 times in 20, so every approved card after shorting was enabled (DUK, MU) was refused. The comparison now covers only what changes when the account itself does: cash, the multiplier, position and available quantities, and every open order. A fill, deposit or new order still trips it. A second bug turned that refusal into a desk-wide block. The reconciliation audit found no broker order for the refused card and recorded `ORDER_NOT_FOUND` as a discrepancy, because `ACCOUNT_CHANGED` was missing from `PREFLIGHT_REJECTIONS`, the list of refusals that provably never reach the broker. The guard test only scanned `live-risk.mjs`. It now also scans the worker's own snapshot, gate and pacing checks and the engine's post-claim approval re-check. That surfaced `ACCOUNT_CHANGED`, `INCOMPLETE_SNAPSHOT`, `INVALID_BROKER_DATA`, `ACTIVATION_REQUIRED`, `DEPLOYMENT_GATE`, `OWNER_PAUSED`, `EXECUTION_DISCREPANCY`, `RECONCILIATION_STALE`, `RESTING_POOL_INCONSISTENT`, the three `PACING_HISTORY_*` codes, `APPROVAL_EXPIRED` and `CONTEXT_EXPIRED`, all now listed. An integrity failure on a stored card is deliberately left off: a tampered row stays a block. The discrepancy already recorded for MU is cleared only by the owner's Acknowledge on that card.


## One over-budget research row blanked the whole Research page

On 2026-12-21 the Research page showed "Research could not be loaded". `listResearch` re-checked each report's stored run coverage against the **old** bounds (at most 5 sources, 8 source opens) and threw a 503 for the entire list on the first row that exceeded them. Runs on 2026-12-17 had saved 7 sources and 10 opens, which `research-runs.mjs` deliberately records rather than punishes, so the saved data was valid and the reader was the stale copy. The reader now uses the bounds the writer enforces (1 to 12 sources, whole counts up to 1000) and clamps the displayed unavailable-source count to the browser's limit of 8. Structurally malformed coverage still fails safe with a 503. A planted regression in `tests/research-store.test.mjs` (7 sources, 10 opens) fails without the fix.

## Every report needs four loaded sources

About a quarter of recent runs had a failed page retrieval, and the desk warned
"limited source coverage" for any failure, however many other pages had loaded.
The larger problem was thinner: in the 14 days to December 23, 2026, 36 of 66
runs ended with fewer than four loaded sources.

- **Warning rule.** A report shows limited coverage only when fewer than 4
  sources loaded. Failed retrievals that other sources replaced show nothing.
- **Budget.** A run may list 8 sources from up to 14 opens (previously 7 and
  10), so failed pages can be replaced.
- **One set of limits.** `RESEARCH_LIMITS` in `src/research-store.mjs` feeds both
  the run writer and the list reader. `public/app.js` mirrors three of them and a
  test holds them equal.
- **Prompts.** The policy and the scheduled prompts require at least 4
  independent loaded sources, replacing pages that fail.

The server does not reject a report with fewer than four sources: the research
has already been paid for, so it is stored and labeled instead.

## Health alerts wait 25 minutes (2026-12-23)

No health push is sent until a problem has lasted `HEALTH_ALERT_GRACE_MINUTES` (25, in `src/health-grace.mjs`). A research slot is judged from the slot itself, or from the start of a run that is still working; everything else from when it first failed. A problem that resolves sooner sends nothing. Until then the status response marks it `pending`, the app shows “Checking…”, and it does not count against `healthy`. `ops/backup-monitor.mjs` applies the same wait when it cannot reach the service, which takes effect when the backup monitor is reinstalled. The buy gate and other safety checks still act on the first failure.

## Status tab history grids (2026-12-23)

`GET /api/health/grid` (owner only) returns the last ten weekdays as two grids: research slots 9–15 ET, and one row per service. Green is a full run or no incident; yellow is a minor or self-recovered issue (fewer than four sources, an unavailable source, a late or retried run, a blocked order); red is a missed or failed run, an outage or an execution failure; grey is not due, market closed or no data. The reading is cached for five minutes per Worker isolate and fetched only while the Status tab is open. It reads a few hundred rows per uncached load. Resolved incidents are now kept for 16 days; days before 2026-12-16 show grey in health-based rows because that history had already been pruned. An incident row is reused when the same fault returns, so an earlier episode of the same fault is not shown.
