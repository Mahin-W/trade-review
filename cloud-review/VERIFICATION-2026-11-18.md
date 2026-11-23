# Latest verified release — November18,12:23 Eastern

- Worker `bec7d49a-9c2c-4969-8da5-41e5177ee24a`; digest `2388d01b24289331a23232253be61a82f8eaf09aab1072891c433fdfeb84e371`; receipt `2026-11-18T17:21:57.302Z`.
- **870 unit tests and four native isolated runtime checks passed.** Independent final reviews passed the activation/expiry/UI changes and final quote-only recovery design.
- Hosted exact assets, private API/bootstrap/cross-origin denials and private-file exclusion passed. Nine-tool research discovery/policy passed in both protocol eras with no trade-approval or execution capability.
- User explicitly approved permanent removal of timed spacing and the15:30 Eastern expiry. Operator policy configuration was installed as an encrypted secret. Live authenticated UI verified120% daily gross turnover,10% slice/name limits,zero timed spacing and15:30 expiry. Original inventory, cash-only and full spent ledger are retained.
- Holdings has Recent orders only. New order ticket and every active proposal origin are in Proposals. Buy/Sell and saved-card deep links select the correct tab. Original manual-vs-Claude provenance remains intact.
- Both UPS/TXG approvals at17:10Z failed STALEDATA before dispatch. Full-snapshot retry was rejected by the project's combined request-budget test; that design was reverted. Final recovery retries only quote GET data up to3 times, keeping ten-second freshness, one coherent account snapshot and original final dispatch deadline. All-stale owner path usesD1=22,brokerReads=13,total=35; no real order is sent.
- Service integration tests prove stale-then-fresh quote2GETs/1syntheticPOST and draft-context2GETs/0trades. Malformed prices are not retried; wide quotes remain subject to existing spread checks; three old responses still fail. No broker POST retry was introduced.
- Claude: zero actual saved same-day cards at12:27 read. Noon transcript and D1 confirm a stale second context followed by TOOL_LIMIT on the attempted third call. Quote retry now happens within one context call. Future actual scheduled completion/cards remain unverified; no manual Claude model run was initiated for this repair.

Earlier verification records follow, in their original time context.

# Current follow-up verification — November 18, 11:53 Eastern

- Worker: `92f5f2db-0324-48fe-bf8f-a0e20ead65bc`.
- Exact digest: `263a152e933e7403f1861cc4f578e14d46f4be1add5eca99a9f089c3ceb4e5dc`; receipt at `2026-11-18T16:50:16.558Z`.
- 860 unit tests and four isolated native checks pass; hosted exact deployed asset/authentication checks pass.
- Regressions cover zero timed spacing during the temporary transition, sequential reconciled submissions, unchanged base timing, no timed-blocker research summary, one Proposals inbox for all origins, deep links/new-ticket navigation, and a countdown capped at policy expiry.
- Live UI confirmed zero timed delay and all pending requests in Proposals. Active transition ends exactly noon Eastern; no permanent daily turnover increase was made.
- D1 records proved initial DIS and TECH failures were PACING_WAIT, 73 seconds and 14 seconds after preceding approvals. Read-only broker history confirms no DIS/TECH order from those rejected records. Rejected records remain immutable.
- At 16:53:03Z, owner-approved NEE/KO/DIS buys were filled and their exact protective stops NEW. No live order was submitted by the assistant. No stop fill or guaranteed execution is claimed.
- A TECH draft retry failed HTTP409 with `IEX quote is stale or unavailable.` Its absence was checked before preparing a later successful pending replacement. Free IEX spreads also block several other proposed legacy exits; those checks were not weakened.

# Trade Review verification — November 18, 2026 UTC

## Regular-session display and expanded charts — November 18, 09:39 Eastern

Worker `ced1e767-e057-41d9-9e2b-838915272099` is deployed. The exact release verification at `2026-11-18T14:36:50.413Z` passed **828 unit tests and four isolated native runtime checks** for digest `f1ea7f11decc18d4730c1d16aa5e1797261f3b96c957036c202c77a7b68e8893`. Hosted checks passed for exact asset hashes, signed-out private API denial, bootstrap/cross-origin protection and private-file exclusion. No application source changed after deployment.

The first native check exposed an invalid test fixture: a Monday-noon test fabricated Sunday history. Only the fixture was corrected to use Monday regular-session bars and explicitly partial coverage; production calendar validation was preserved. The first hosted check encountered the canonical attribution asset's 307 redirect. Its test expectation was corrected, then the complete hosted check passed. Neither correction required changing deployed application code.

Outside regular trading, displayed stock marks and selected account-history ranges now anchor to the latest official regular-session close, including early closes, weekends and DST. Closed account equity requires an actual completed closing-minute observation; it never substitutes current extended-hours account equity. Intraday charts discard premarket/postmarket and terminal closing labels. Account-history intervals are clipped to the official close; stock history excludes incomplete bars. Missing calendar, close or stock marks remain unavailable. Current cash, quantities and operational broker checks remain fresh: a real deposit or position change is not hidden to promise a permanently frozen account. Closed holding valuations use verified closing marks with current quantities/cost basis; unsupported daily position P&L stays unknown. All seven saved live-provider range checks returned usable account performance with disclosed partial history where appropriate, and stock history was checked across the 29 held symbols.

Manual Buy/Sell entry is simplified while retaining an exact review and separate approval before order submission. The expanded holding view is dark and supports actual OHLC candlesticks, volume, price/time axes and point inspection. Invalid/missing OHLC remains unavailable rather than becoming fabricated candles; close-only data can still provide a line. A 390-pixel mobile browser layout showed no horizontal overflow. The authenticated hosted HPE view showed real candlesticks, volume and axes; `.local/regular-session-expanded-live.png` records that browser observation. These checks do not establish a new iPhone notification receipt.

All seven existing weekday schedules were saved and verified enabled at `2026-11-18T13:35:29.575Z`: 09:00 Opus and 10:00–15:00 Sonnet, Eastern. The saved instructions include reviewing existing holdings and considering supported replacements within current limits. The proposed one-time 120% gross-turnover transition in `docs/superpowers/plans/2026-11-18-one-time-transition.md` remains **review-only, not activated**. No forced liquidation, 80% investment outcome or profitable result is established.

**Automatic research is not yet verified working.** The actual 09:00 scheduled Opus run, observed around 09:16, could not discover connector tools and failed before acquiring a Trade Review research lease. At the read-only `2026-11-18T14:31:32.722Z` checkpoint, the broker was active/unblocked with cash-only settings, 29 positions, two existing broker orders and zero app orders. Broker, quotes, calendar, reconciliation, protection, scheduled monitoring and backup checks passed; missing morning research and the older failed research receipt remained visible.

Claude's UI showed the connector connected and all nine tools set to Always allow, but that did not make the historical failed session discover tools. After changing tool loading from lazy discovery to “Tools already loaded” and toggling the same connector off/on in a new Sonnet 5.5 session, an actual `get_research_policy({scheduledHour:10})` call succeeded at `2026-11-18T14:39:01.194Z`, returning run key `research-20261118T15`. Its `canTrade:false` is expected for this research-only tool scope. The old session retry remained unavailable. This proves tool access in the new diagnostic session, **not repair of the scheduler or success of the next automatic 10:00 run**, which is still unobserved. Two small public-policy-only diagnostic attempts were used; no research lease, private account context, proposal, approval, cancellation or live order was initiated by the assistant.

Evidence: `.local/verified-release.json`, `.local/regular-session-final-release.log`, `.local/regular-session-deployment.log`, `.local/regular-session-hosted.log`, `.local/regular-session-mcp.json`, `.local/regular-session-periods-live-final.log`, `.local/regular-session-stocks-live.log`, `.local/morning-transition-schedule-receipts.json`, `.local/regular-session-readiness.log`, and `.local/regular-session-claude-policy-dom.txt`. The dated historical records below are retained; their earlier readiness observations are not current status.

## Historical verification records

This record separates local tests, live read-only provider observations, saved Claude settings and production deployment evidence. It does not claim that a future research run, order or notification will succeed.

The release below includes the tested narrow connector-alert repair. Its deployment and post-deployment checks are verified; the future scheduled research run remains unobserved.

## Selected-period performance release — November 17, 21:48 Eastern

Worker `dd312d48-5c24-4eb2-9939-b45e294bcb50` supersedes the earlier releases below. Exact verification at `2026-11-18T02:46:45.937Z` covered source digest `8fce1d6edcbba83fde5e34bdc5550874fc63af7ed737623b4a2ffa9552d8266b`: **788 unit tests and four isolated native runtime checks passed**. The first native run was blocked by sandbox loopback access; rerunning the entire release with loopback permission passed. Remote schema preflight and deployment passed, followed by exact hosted asset hashes, signed-out private endpoint denial, bootstrap/cross-origin protection and private-file exclusion. Claude discovery still returned nine tools and unchanged hash `67e04ddc57a76a31652e39ff6fdc147c1fe8d90d234494b1d80f4f22d1a2c595` at `2026-11-18T02:47:40.555Z`.

The existing seven stock range buttons now also control account P&L dollars, return percentage and an interactive account-equity chart. Day means trailing 24 hours, week seven days; calendar month/year subtraction preserves New York time and clamps month ends. Requested and observed dates are explicit. Current cash, invested value, unrealized P&L and the USD 3,000 lifetime comparison remain independent. Account history includes cash and positions since sold; it is not reconstructed from today's holdings.

Short-range performance uses a completed minute baseline at or immediately before the requested boundary. Month-and-longer ranges use the same validated daily series for both history and baseline, avoiding observed inconsistencies between older daily and minute records. Daily coverage is marked limited and uses the nearest positive observation at/before the requested boundary within seven days, or the actual first available history when the account is younger. Initial date-only funding ambiguity can move that baseline to a later actual observation. No account history or equity is invented. Completed intraday intervals are shown; unfinished equity is excluded while any funding evidence in that interval is conservatively retained.

P&L subtracts verified external funding from observed equity change. Dividends, interest and fees remain outcomes. A simple percentage is shown only when the baseline is positive and no external funding occurred. Incomplete/ambiguous transfer coverage, discrepancies between provider funding signals and activities, unknown cashflow types, invalid history and zero baselines never become invented performance. Invalid provider responses suppress the affected statistics. Caught provider transport failures now also record a failed `api.portfolio` watchdog observation; ordinary partial history or ambiguous funding does not masquerade as an outage.

Live read-only account probes at `2026-11-18T02:44:22Z` covered all seven ranges using 25 fixed-origin GET requests. 1H/1D/1W returned minute-based boundaries; 1M/3M returned daily partial boundaries. 1Y/5Y correctly began at the first usable post-funding observation, July 16 at 20:00 Eastern, with actual observed equity USD 3,000. These are local-reader/live-provider checks, separate from hosted authentication. Stock history probes at `02:45:05Z` returned usable observations for all 29 holdings in 1D through 5Y; 1H correctly returned `NO_BARS` because the whole trailing hour was outside regular trading. No previous-session fallback was substituted.

The loopback synthetic browser preview verified shared weekly/monthly controls, keyboard point inspection, search independence and a 390-pixel phone layout with no horizontal overflow. The authenticated production desk then verified actual account results for 1D, 1W and 1Y, all 29 weekly stock charts, limited inception coverage and keyboard inspection of the actual USD 3,000 first point. It was returned to 1D. The screenshot is `.local/period-performance-live.png`, with a matching private DOM record. No phone-device receipt or future scheduled run is claimed by these browser checks.

At the final read-only health check, `2026-11-18T02:48:22.170Z`, the broker was active/unblocked with cash-only settings, 29 positions, two pre-existing open orders, zero app orders and no short exposure. The only failed watchdog observation remained the older `research-20261117T20` / `RESEARCH_FAILED` receipt. This feature release does not establish that tomorrow's research will succeed. **Zero live orders, approvals, cancellations, proposals or research runs were initiated as tests.**

Evidence: `.local/period-performance-release.log`, `.local/verified-release.json`, `.local/period-performance-deployment.log`, `.local/period-performance-hosted.log`, `.local/period-performance-mcp.json`, `.local/portfolio-periods-live-verification.json`, `.local/period-stock-history-live-verification.json`, and `.local/period-performance-readiness.log`. Relevant researched patterns and official provider references are in `docs/superpowers/plans/2026-11-17-period-performance.md`.

## Account-summary follow-up — November 17, 20:33 Eastern

Worker `95792458-baa6-42c2-8f00-8d49a26e03e8` supersedes the dark-interface checkpoint below. Exact verification completed at `2026-11-18T01:32:58.045Z` for digest `345b3bd8929ac59fb31b7675d27702781fd0321b35675d5cc210887401542457`: **747 unit tests and four native runtime checks passed**. The native broker route verified the configured starting capital and exact cash/equity summary. Hosted exact assets/private endpoint checks passed. No live orders were submitted.

The user supplied an exact USD 3,000 initial balance. It is stored as deployment configuration, with no live balances hardcoded. The top four metrics are nonnegative cash capped by broker non-marginable buying power, current holdings market value, current-holdings unrealized dollar P&L, and `(account equity - initial capital) / initial capital * 100`. Missing/invalid optional inputs remain unavailable; no guessed starting balance or cash fallback is used. This comparison is not adjusted for later deposits or withdrawals. The summary disclosure gives equity and the dollar change; individual holdings retain their existing detailed daily/overall metrics.

Regressions cover divergent account versus unrealized performance, invalid/zero baselines, zero equity, sub-cent precision, missing buying power, refreshed values, search independence and logout. All 144 UI tests passed. A 390-pixel browser preview verified two columns and no horizontal overflow; desktop verified four columns. Authenticated production UI verified four metrics, the configured baseline and 29 actual holdings. The screenshot is `.local/account-summary-live.png`; logs are `.local/account-summary-release.log`, `.local/account-summary-deployment.log` and `.local/account-summary-hosted.log`.

Provider semantics were checked against [Alpaca account documentation](https://docs.alpaca.markets/us/docs/account-plans). Available cash is a display observation, not a guarantee that a proposed order passes settlement, reservation, exposure or other execution checks.

## Prior dark-interface release and deployment

| Check | Evidence |
| --- | --- |
| Release verification | 2026-11-18T01:23:48.602Z — November 17, 20:23 Eastern |
| Unit tests | 742 passed |
| Native runtime checks | Four passed: Worker/auth, push, live-service integration and watchdog |
| Verified source digest | `e573cc92ebf253d5be4d6bb41c17aa42e88fa52d806d6fb036cccd200d99a4ec` |
| Schema | Migration `0019_portfolio_reviews.sql` already applied remotely |
| New Worker version | `7947379d-540b-49ad-b805-bc7b3a4999ce` |
| Hosted assets, authentication and private-file checks | Passed on the final deployment: exact asset hashes, signed-out private API/bootstrap denials, cross-origin denial and private-file exclusion |
| Hosted MCP discovery and owner UI checks | Verified at 2026-11-18T01:24:29.197Z: nine tools; unchanged metadata hash `67e04ddc57a76a31652e39ff6fdc147c1fe8d90d234494b1d80f4f22d1a2c595`; authenticated live dark desk showed 29 holdings and 29 1D charts |
| Real orders submitted as release tests | Zero |

The private release receipt is `.local/verified-release.json`; the final run log is `.local/dark-holdings-history-final-release.log`. Hosted evidence is `.local/dark-holdings-history-final-hosted.log`, MCP discovery is `.local/dark-holdings-history-final-mcp.json`, and the production health checkpoint is `.local/dark-holdings-history-final-readiness.log`. Native runtime checks use isolated D1 and intercepted external requests; synthetic settings, approvals, fills and notifications are not live transactions. This documentation update did not modify source or tests.

## Owner interface

The dark desk has four tabs: Holdings, Claude Proposals, Status & Alerts, and Research. Holdings contains all current Alpaca positions, including positions acquired by the old strategy. Manual reviews stay in Holdings; active Claude proposals require a durable Claude creation receipt. Exact quantity, limit, order terms, protective-stop authorization and rationale remain visible before approval.

Holdings displays total remaining-share purchase cost, current worth, broker unrealized P&L in dollars and percent, and broker intraday P&L in dollars and percent. Per-share entry/mark prices are in the expanded view. Acquisition age remains unknown where the broker cannot establish it; the app does not infer the age of old or mixed lots from a recent app fill.

The portfolio summary covers all open positions, independently of the search filter. Dollar totals are exact decimal sums and require complete corresponding fields. Overall percent uses total unrealized P&L divided by total cost basis. The explicitly computed daily open-holdings percentage uses total intraday P&L divided by total market value minus that P&L, only for long positions with a positive verified basis. It is not a whole-account return; closed trades, cash and dividends are excluded. Empty holdings have zero dollar totals and unknown percentage returns. Missing observations are not replaced by zero.

Symbol search and ten sort choices are available: name, current worth, purchase cost, unrealized P&L dollars, overall percent, today P&L dollars, today P&L percent, today price change, selected-range price change, and shares. Null values sort last in both directions; decimal quantity sorting does not discard fractional precision.

Local browser checks covered all four tabs, switching all seven chart ranges, holding expansion, and the 390-pixel mobile layout without horizontal overflow. Those full-range/layout observations used a loopback synthetic fixture. A separate authenticated hosted check on the preceding `2140c92f` deployment confirmed the dark four-tab desk, all 29 current holdings, 29 visible 1D charts and expanded HPE details. The hosted 1W range and descending selected-range price-change sort were also verified, then restored to 1D/name ascending. Local all-seven-range browser evidence is `.local/dark-ranges-browser.json`. After the final deployment, the authenticated desk was reloaded again and confirmed 29 visible charts and the dark four-tab interface. The refreshed hosted screenshot and DOM are `.local/dark-holdings-live.png` and `.local/dark-holdings-live-dom.txt`; no synthetic fixture is deployed. CSS parsing passed for Safari 17 with no warnings. Main text/button contrast pairs were checked at at least 6.5:1.

## Price-history evidence

Charts use real Alpaca IEX bar closes for 1H, 1D, 1W, 1M, 3M, 1Y and 5Y. Owner authentication precedes a fresh account binding and current-holdings read. The request cannot choose arbitrary symbols or provider URLs. Provider requests are GET-only, fixed-origin, bounded to eight pages, one megabyte per response and an eight-second total deadline. No order or approval API is called.

Short ranges use the official calendar and regular sessions, including weekends, premarket, DST and early closes. Longer ranges use New York calendar-date windows and daily, weekly or monthly bars; they do not claim independently verified five-year session completeness. Incomplete buckets are excluded. Each chart is explicitly first-to-last observed stock-price movement, not position P&L or total return. Split/spin-off adjustment excludes cash dividends; gaps and partial pagination remain explicit. A single or missing observation yields no inferred performance figure or synthetic line.

A read-only live-provider probe ran from **2026-11-18T01:12:37.544Z to 01:12:39.234Z** using the local release source and existing Alpaca credentials. All 29 current holdings returned available series in all seven ranges, with zero partial/unavailable rows in that observation and 31 GETs total. This means complete pagination and usable returned observations; it does not mean every interval has IEX trades or that the data cover the entire consolidated market. No reports, proposals or orders were created. The private receipt is `.local/live-history-verification.json`. This probe is separate from a hosted owner-session test.

## Expanded holding details

Only an authenticated owner can request details for a symbol verified as currently held. Optional provider/database failures leave their sections unavailable without hiding the position or exposing raw errors.

- **Dividends:** At most two 100-row pages of DIV activities, selected within a 365-day activity-creation window, then filtered to the holding symbol. Explicitly pending/canceled activities are not summed as credited records. Reversals remain signed. Partial empty coverage is unknown, not zero income. Fees, withholding, other distribution codes, future yield and lifetime income are outside this total; dividend cash is not added to unrealized P&L.
- **News:** At most ten sanitized, relevant provider headlines. The newest 15 minutes are excluded; provider delays may be longer. Publication and retrieval times are shown. No headlines returned does not establish that no news exists.
- **Recent evaluations:** The latest eligible dated, account-bound private portfolio snapshot and up to five durable Claude proposals for the exact symbol. Snapshot metrics are not invented hold advice; no claim is made that every hold/trim/sell rationale is persisted. Old data retain their original dates.

The read-only provider probe for these endpoints found 29 positions, a non-full first DIV page with 13 account activity records and no HPE-tagged DIV entries in that bounded response, plus four related HPE news items. No lifetime dividend conclusion follows from that absence. The sanitized receipt is `.local/probe-holding-details-providers.json`. The subsequent authenticated hosted HPE details view also showed zero matching DIV records with complete coverage of the bounded window, four related news articles and a saved Claude rationale. It honestly showed no private portfolio snapshot yet; that absence was not replaced by a claimed hold evaluation.

## Claude schedules and research repair

All seven weekday tasks were saved with exact current instructions and verified enabled at **2026-11-18T00:48:36.724Z**. The schedule remains 09:00 Opus 5.5 and hourly 10:00–15:00 Sonnet 5.5, America/New_York. The private receipt is `.local/portfolio-four-tabs-schedule-receipts.json`; it records saved settings, not execution of a subsequent timed task.

The source-order repair tells Claude to search for a core primary source first and open the exact observed result URL before spending the existing budget on optional indicators. Guessed newsroom paths, reconstructed URLs, snippets and rejected fetches do not count as opened evidence. This addresses the observed 15:00 run's source-access failure while preserving its immutable failed receipt; it does not retroactively create a successful report or portfolio review.

For new open-session hourly runs, the public report precedes private holdings access. The first empty-symbol context call supplies bounded portfolio observations across current holdings. Claude may then obtain fresh selected-symbol context and prepare zero to three supported optional cards. A server completion requirement checks that required portfolio data were recorded; it cannot prove the model thoughtfully evaluated every holding. Private account data remain excluded from public web queries and public reports. Each trade still requires its own exact owner approval and fresh broker checks.

**The next automatic run with these exact saved instructions has not yet been observed.** Saved schedules, working tools, live read-only data and passing tests do not guarantee autonomous source access, complete research, delivery, a fill, profitability or index outperformance. No live order was submitted as part of this release's implementation or testing.


## Production health checkpoint

At **2026-11-18T01:24:52.600Z**, the live account checks were active/eligible with the cash-only configuration, 29 positions and two open broker orders. No app order was active. These are dated read-only observations, not a guarantee about subsequent broker state.

The earlier 15:00 research failure remains visible and immutable. A separate `mcp.protocol` invalid-request observation was reproduced as a false alert: after successful initialization, the SDK probes an optional SSE GET, and this stateless endpoint correctly responds 405. The repaired telemetry recognizes that exact expected probe without raising a failure. The regression and native checks passed in the final 742-test release. Authentication, unsupported-method and malformed-POST protections remain intact; MCP metadata and trade authority did not change. After deployment, `mcp.protocol` was OK with last success at **2026-11-18T01:24:29.091Z**. The final MCP discovery still returned the same nine tools and unchanged metadata hash. At the final health checkpoint, the only failed observation and active incident was the old `research-20261117T20` / `RESEARCH_FAILED` record. The deployment and hosted UI checks above must not be read as proof of tomorrow's scheduled research.
