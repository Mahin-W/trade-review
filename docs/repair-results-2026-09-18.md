# September 18 repair record

Authorized change: fix audited trading-integrity problems and reduce unnecessary turnover. Preserve the original three-month SPY comparison baseline. No portfolio liquidation or reset is part of deployment.

## Trading behavior

- All holdings, including ETFs, receive a daily blended review, one assessment per supervisor cycle. An invalid/busy model response is retried later and cannot authorize new risk.
- An ordinary thesis sale needs valid sell/close decisions on two separate market dates. A valid HOLD clears that confirmation history. There is no automatic sale because a week ended, a ranking slipped, or another stock ranks higher.
- Emergency stops, cash-only enforcement, and a breached single-name risk ceiling remain independent. Sector diversity constrains new entries, not forced sales of existing holdings.
- New entries require an explicit valid BUY, fresh source dates from a session with at least 90% of the full cross-section, available slots, and unreserved cash. Pending orders survive restarts and date changes; rejected intentions are not reported as owned stock.

## Execution and data repairs

Risk maintenance runs before startup rebuilding and each supervisor cycle. Whole-share trailing stops are reconciled in place, with persisted software high-water marks protecting fractional remainders. Cancellation must be confirmed before another exit. Actual fills determine local PDT accounting; uncertain submissions retain reservations.

Unbounded ranking scores are separate from model probabilities. JSON action, symbol, reason and size are validated. Filing dates are parsed in batches rather than using the measured slow per-row conversion. Fundamental observations retain reporting periods and use deterministic, matched annual statements after their filing dates. Momentum and next-session backtest labels are corrected. Incompatible saved models are rejected; degraded training data cannot initialize a new model.

The historical backtest remains a model-only diagnostic, not proof that the live LLM strategy beats SPY. Learning starts a new evidence schema: fixed exchange-session horizons, strictly timestamped inputs, independent observation windows, and missing-data deferral. Earlier observations are preserved but excluded from new adaptive weight evidence. Analyst and quality weights lack separate measured attribution and are not presented as learned.

## Free model options

Added explicit free OpenRouter fallbacks on the existing key:

- `inclusionai/ling-3.0-flash-fin:free`
- `nvidia/nemotron-3-ultra-550b-a55b:free`

Both passed four synthetic decision cases plus the complete production-prompt compatibility check. All ten responses reported cost zero. These are format/instruction tests, not investment-performance tests. Both share the account's free quota; they do not add two independent quotas. Paid model IDs and paid plugins are refused on this route.

Provider budgets and cooldowns persist across process restarts. Groq keys share a conservative daily allowance and spacing; rate-limit responses defer work instead of sleeping through repeated retries. The smart-money extractor also uses that shared router.

Sources: [Ling finance model](https://openrouter.ai/inclusionai/ling-3.0-flash-fin:free), [OpenRouter free catalogue](https://openrouter.ai/collections/free-models), [Groq limits](https://console.groq.com/docs/rate-limits).

## Operational limits

Fractional protection depends on the running process and fresh prices; native trailing orders do not cover fractional shares. Long data rebuilds and network delays are not hard real-time. Learning uses IEX boundary-minute prices as proxies, not guaranteed execution prices. None of these repairs establishes a predictive edge or guarantees profits.

## Live data verification

The September 18 feed contained only 736 of 976 names, versus 976 on September 17. The final ranking therefore uses September 17; a partial latest session is not described as complete. Compatible fundamental facts were rebuilt for 838 companies. AAPL, MSFT and NVDA produced identical matched annual snapshots after reversing their real input rows.

## Final verification

165 regression tests passed locally and on the Oracle server. Deployed Python file hashes matched the tested files. The rebuilt schema-2 model and September 17 ranking passed validation: 976 stocks, with model probabilities in [0,1] and ranking scores kept separate. The service was active with zero crash restarts. All 15 holdings and their quantities were unchanged; cash remained $205.37. Nine whole-share trailing orders were accepted by Alpaca, and persisted software high-water marks covered all 15 positions. The original freeze start/equity/SPY baseline matched the backup exactly.

The migrated SEC cache remains marked incomplete from its original fetch; the next scheduled refresh will retry it under the corrected empty-versus-failed response handling. Existing compatible data remain usable. No claim is made that every company supplied complete fundamental inputs.
