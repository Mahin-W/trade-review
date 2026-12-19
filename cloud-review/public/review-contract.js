// The one source of truth for the numeric rules that BOTH the worker and the
// browser must agree on. It lives under public/ so the browser can import it
// directly and the worker bundle can import the same file.
//
// Every value here was previously written out twice — once in src/ and once in
// public/app.js — and drifted on 2026-11-19 when the server rules were relaxed
// but the client copies were not. A card the server considered valid was then
// silently rejected by the browser and never shown. Do not re-inline these.

// Quote freshness. Alpaca's free feed is IEX, a single exchange, so a thinner
// name's last quote is routinely minutes old. A reviewed order is a DAY LIMIT
// order, so the approved limit price caps execution, not the quote's age.
export const QUOTE_MAX_AGE_MS = 1800000;     // 30 minutes (owner decision 2026-12-18; was 15)
// Account snapshot, market clock and risk-check timestamps are fetched at
// approval time and must be current: stale account data can double-spend cash.
export const SYSTEM_MAX_AGE_MS = 10000;      // 10 seconds
export const FUTURE_SKEW_MS = 2000;
export const ABSOLUTE_MAX_AGE_MS = 86400000; // 1 day

// How long a context proof may be used to CREATE a card.
export const CREATE_WINDOW_MILLISECONDS = 600000;
// Legacy two-minute proofs stay valid; saved deadlines are never recomputed.
export const SUPPORTED_CREATE_WINDOWS = Object.freeze([120000, CREATE_WINDOW_MILLISECONDS]);
export const supportedCreateWindow = window => SUPPORTED_CREATE_WINDOWS.includes(window);

// How long the owner has to review a card.
// 90 minutes since 2026-12-18. The earlier 15, 30 and 60 minute deadlines stay
// supported because saved cards and proofs keep the deadline they were made with.
export const LIVE_REVIEW_MILLISECONDS = 5400000;
export const SUPPORTED_REVIEW_DURATIONS = Object.freeze([900000, 1800000, 3600000, LIVE_REVIEW_MILLISECONDS]);
export const supportedLiveReviewDuration = duration => SUPPORTED_REVIEW_DURATIONS.includes(duration);

// Display history ranges, and the bar timeframe each one resolves to. The
// browser validates the timeframe the worker returns, so both must name the
// same mapping or every history response is rejected as unverified.
export const HISTORY_RANGES = Object.freeze(['1H','1D','1W','1M','3M','1Y','5Y']);
// Ranges sampled inside the regular session, rather than one bar per day.
export const INTRADAY_RANGES = Object.freeze(['1H','1D','1W']);
export const PORTFOLIO_FRAMES = Object.freeze({'1H':'1Min','1D':'5Min','1W':'1H','1M':'1D','3M':'1D','1Y':'1D','5Y':'1D'});
export const HOLDING_FRAMES = Object.freeze({'1H':'1Min','1D':'5Min','1W':'30Min','1M':'1Day','3M':'1Day','1Y':'1Week','5Y':'1Month'});

// Performance baseline tolerances. The browser checks that the observed start
// the worker reports falls inside the window it asked for, using these same
// allowances: the exact minute observation before the start, or, for daily
// series, an actual observation up to a week earlier.
export const BASELINE_MINUTE_TOLERANCE_MS = 120000;   // 2 minutes
export const BASELINE_DAILY_LOOKBACK_MS = 604800000;  // 7 days

// Risk-limit ceilings the BROWSER enforces when it verifies a trading status.
// These are upper bounds on what the server may report, not the policy itself:
// the live policy sets the actual numbers in src/live-risk.mjs.
//
// This exists because the bound was hard-coded in public/app.js as 120 while
// the server's dailyTurnoverPercent was raised to 150 on 2026-11-26. validTrading
// then rejected every status payload, the browser never populated state.intents,
// and EVERY proposal became invisible with only a generic "could not be verified"
// message -- a real pending ILMN exit sat unseen for a full session. That is the
// second time a client copy of a server number drifted, so the number lives here
// now and `tests/review-contract.test.mjs` fails if the live policy exceeds it.
export const MAX_DAILY_TURNOVER_PERCENT = 400;
export const MAX_ALLOCATION_PERCENT = 100;
export const withinTurnoverCeiling = percent =>
  percent === undefined || (Number.isFinite(percent) && percent > 0 && percent <= MAX_DAILY_TURNOVER_PERCENT);

// Which reviewed protective child the owner may cancel.
//
// This existed in three hand-written copies: the render gate in public/app.js,
// the click handler right beneath it, and the server gate in
// src/live-trading.mjs. On 2026-11-27 the render gate and the server gate were
// widened to let the owner clear a stop the broker had moved away from its
// approved trigger (state UNKNOWN, reason PROTECTION_MISMATCH) -- and the click
// handler was missed. So the control rendered, the owner tapped it, and the
// handler returned on its stale state list before sending anything: no request,
// no error, no operator action row, a button that did nothing. NEE's stop stayed
// live for another day and kept every buy blocked.
//
// The lesson is the same one the turnover ceiling above taught: a rule both
// sides enforce is written once, here, and `tests/review-contract.test.mjs`
// fails if a literal state list reappears in either consumer.
export const PROTECTION_MISMATCH_REASON = 'PROTECTION_MISMATCH';
export const WORKING_PROTECTION_STATES = Object.freeze(['ACKNOWLEDGED', 'PARTIALLY_FILLED']);
export const cancellableProtection = child =>
  WORKING_PROTECTION_STATES.includes(child?.state)
  || (child?.state === 'UNKNOWN' && child?.reason === PROTECTION_MISMATCH_REASON);

// Every refusal code the local validator can raise strictly BEFORE the one
// permitted broker POST. A null dispatch timestamp is deliberately NOT proof on
// its own: legacy rows predate that column, and a generic BROKER_REJECTED means
// the POST did happen, so those must stay unresolved. The reason is what proves
// the refusal came first -- which makes the list's completeness load-bearing.
//
// It was incomplete. It held five quote codes (the browser copy only three), so
// a CFR exit correctly refused ASSET_UNAVAILABLE on 2026-11-30 was read as a
// genuine ORDER_NOT_FOUND and recorded as a discrepancy. One such row blocks
// EVERY new proposal on the account, and the acknowledge control is gated on
// the same list, so there was no owner exit either: a correct refusal produced
// a deadlock behind a "Review trade" button that silently did nothing.
//
// These are the codes live-risk.mjs raises, plus the two pre-POST stages.
// tests/shared-contract.test.mjs reads that module and fails if it can raise
// one this list has not got, so the list cannot fall behind again.
export const PREFLIGHT_REJECTIONS = Object.freeze([
  'SNAPSHOT_UNAVAILABLE','VALIDATION_FAILED',
  'ACCOUNT_BLOCKED','ASSET_UNAVAILABLE','ASSET_UNVERIFIED','CASH_ONLY_SETUP','CLOSING_ONLY','EXTERNAL_ORDER',
  'FRACTIONAL_UNAVAILABLE','GROSS_LIMIT','INCOHERENT_SNAPSHOT','INSUFFICIENT_SHARES','INVALID_DATA','MARKET_CLOSED',
  'MINIMUM_BUY','NAME_LIMIT','PACING_UNAVAILABLE','PACING_WAIT','PACING_WINDOW','POLICY_CHANGED','PRICE_MOVED',
  'PROTECTED_POSITION','PROTECTION_PRICE','PROTECTION_REQUIRED','PROTECTION_UNRESOLVED','RESTING_EXPIRED',
  'RESTING_EXPIRY_UNVERIFIED','RESTING_MARKETABLE','RESTING_TURNOVER_LIMIT','SECTOR_LIMIT','SLICE_LIMIT','STALE_DATA',
  'TRADING_SUSPENDED','TRANSITION_ORIGINAL_BUY','TURNOVER_LIMIT','WIDE_QUOTE','WRONG_ACCOUNT',
  // Both were raised before the POST all along, but the guard's regex skipped
  // any check whose condition held a comma -- Math.min(cash,...) -- so a buy
  // refused for cash would have been audited as a missing broker order.
  'INSUFFICIENT_CASH','TRANSITION_INVENTORY',
  // Short-side refusals, all decided before the POST.
  'LONG_POSITION','NO_SHORT_POSITION','NOT_SHORTABLE','SHORT_EQUITY','SHORT_LIMIT','SHORT_POSITION','SHORTING_DISABLED',
  // Raised by the worker's own snapshot and gate checks (live-trading.mjs),
  // all before markDispatchStarted. The guard used to scan live-risk.mjs only,
  // so an ACCOUNT_CHANGED refusal was audited as a missing broker order and
  // blocked every new order on 2026-12-16.
  'ACCOUNT_CHANGED','INCOMPLETE_SNAPSHOT','INVALID_BROKER_DATA','ACTIVATION_REQUIRED','DEPLOYMENT_GATE',
  'OWNER_PAUSED','EXECUTION_DISCREPANCY','RECONCILIATION_STALE','RESTING_POOL_INCONSISTENT',
  'PACING_HISTORY_INCOMPLETE','PACING_HISTORY_INVALID','PACING_HISTORY_UNVERIFIED',
  // freshApproval in live-execution.mjs re-runs after the claim, before the POST.
  'APPROVAL_EXPIRED','CONTEXT_EXPIRED',
  // Pair-leg sequencing, decided in freshApproval via the injected pairLegCheck
  // hook before the POST: no hook, an unfilled/partly filled leg 1, or a child
  // that does not trace to the owner's approved parent card.
  'PAIR_UNVERIFIED','PAIR_LEG1_UNFILLED','PAIR_LEG1_INCOMPLETE','PAIR_PARENT_MISMATCH','PAIR_STOP_PENDING',
  // A pair exit is refused while the short's protective stop is still live.
  'PAIR_EXIT_STOP_LIVE',
  // Allocation limits decided in validateLiveSnapshot before the POST.
  'SWING_LIMIT','PAIR_SLEEVE_LIMIT','PAIR_SYMBOL','PAIR_SYMBOL_HELD']);
// A refusal that provably never reached the broker: a pre-POST reason AND no
// trace of a dispatch or a fill. Both halves are required. The browser kept a
// looser copy of the structural half as well; this is the one definition.
// The browser's intent shape carries no fill detail, so an absent field is not
// evidence of a fill; a field that IS present must be empty. The worker always
// supplies all four, so this stays exactly as strict there, and the browser's
// decision only chooses which control to show -- the worker re-checks before
// anything happens.
const noTrace = value => value === undefined || value === null || value === 0 || value === '0';
export const localPreflightRejection = intent =>
  intent?.state === 'REJECTED' && PREFLIGHT_REJECTIONS.includes(intent.reason)
  && intent.dispatchStartedAt === null && intent.brokerOrderId === null && intent.brokerStatus === null
  && intent.filledQty === 0
  && noTrace(intent.reservedCash) && noTrace(intent.remainingQty)
  && noTrace(intent.filledAveragePrice) && noTrace(intent.filledNotionalCents);
