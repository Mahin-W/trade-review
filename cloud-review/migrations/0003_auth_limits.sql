ALTER TABLE auth_challenges ADD COLUMN source_hash TEXT;
CREATE INDEX auth_challenges_source ON auth_challenges(source_hash, expires_at);

CREATE TABLE auth_source_limits (
  source_hash TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts > 0)
);
CREATE INDEX auth_source_limits_window ON auth_source_limits(window_start);
