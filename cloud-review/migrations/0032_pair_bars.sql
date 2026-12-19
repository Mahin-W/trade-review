-- Daily-close cache for the pair-trading watchlist. One row per symbol, replaced
-- whole by the once-a-day refresh; closes and dates are parallel JSON arrays,
-- oldest first, so hourly runs read history here instead of from Alpaca.
CREATE TABLE IF NOT EXISTS pair_bars (
  symbol TEXT PRIMARY KEY,
  as_of TEXT,
  closes TEXT NOT NULL,
  dates TEXT NOT NULL,
  refreshed_at TEXT NOT NULL
);
