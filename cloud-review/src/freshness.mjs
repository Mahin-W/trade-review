// Freshness budgets, separated by what the timestamp actually protects.
//
// QUOTE: Alpaca's free feed is IEX — a single exchange. For thinner names its
// last quote is routinely minutes old, which is normal market data, not a fault.
// A reviewed order is a DAY LIMIT order, so the owner-approved limit price, not
// the quote's age, is what caps the execution price. A wider quote budget can
// therefore leave an order unfilled, but cannot fill one worse than approved.
// Rejecting those quotes instead lost approved orders (TXG, UPS on 2026-11-18)
// and burned the hourly research context budget, which failed whole runs with
// TOOL_LIMIT and produced zero proposals for that hour.
//
// SYSTEM: the account snapshot, market clock and risk-check timestamps are
// fetched by this service at approval time and must be current. Stale account
// data can double-spend cash across concurrent orders, so these stay tight and
// are deliberately NOT relaxed here.
// These values now live in public/review-contract.js so the browser imports the
// exact same numbers. Re-exported here so existing server imports are unchanged.
export {QUOTE_MAX_AGE_MS, SYSTEM_MAX_AGE_MS, FUTURE_SKEW_MS, ABSOLUTE_MAX_AGE_MS} from '../public/review-contract.js';
