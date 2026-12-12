-- The health page reads the owner's recent research runs on every load, and
-- without an index SQLite scans the whole table and sorts it: 235 rows read
-- per call, ~1,800 calls a day, to return at most a couple of weeks of runs.
-- Covering (owner, started_at DESC) lets it seek to the window and stop.
CREATE INDEX IF NOT EXISTS research_runs_owner_started
  ON research_runs(owner, started_at DESC);
