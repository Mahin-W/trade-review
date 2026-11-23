-- Private broker observations are dated research, never order authority.
CREATE TABLE portfolio_reviews (
 id TEXT PRIMARY KEY,
 owner TEXT NOT NULL CHECK(owner='owner'),
 account_id TEXT NOT NULL,
 mode TEXT NOT NULL CHECK(mode='live'),
 run_key TEXT NOT NULL,
 run_token TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 valid_until INTEGER NOT NULL CHECK(valid_until>created_at AND valid_until<=created_at+1800000),
 payload TEXT NOT NULL CHECK(json_valid(payload) AND length(payload)<=150000),
 content_hash TEXT NOT NULL CHECK(length(content_hash)=64),
 UNIQUE(owner,account_id,run_key)
);
CREATE INDEX portfolio_reviews_created ON portfolio_reviews(created_at);
CREATE TRIGGER portfolio_reviews_immutable BEFORE UPDATE ON portfolio_reviews
BEGIN SELECT RAISE(ABORT,'Private portfolio snapshots are immutable'); END;
-- Existing in-flight slots retain their original completion contract.
ALTER TABLE research_runs ADD COLUMN portfolio_required INTEGER NOT NULL DEFAULT 0 CHECK(portfolio_required IN (0,1));
CREATE TRIGGER research_portfolio_requirement_immutable BEFORE UPDATE ON research_runs
WHEN NEW.portfolio_required!=OLD.portfolio_required
BEGIN SELECT RAISE(ABORT,'The run portfolio-data requirement is immutable'); END;
