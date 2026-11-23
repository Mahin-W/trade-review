CREATE TABLE research_reports (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL CHECK (owner = 'owner'),
  run_key TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (length(payload) <= 60000),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  created_at INTEGER NOT NULL,
  UNIQUE(owner, run_key)
);
CREATE INDEX research_reports_owner_date ON research_reports(owner, created_at DESC);

CREATE TABLE research_rate_limits (
  owner TEXT PRIMARY KEY CHECK (owner = 'owner'),
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts > 0 AND attempts <= 120)
);
