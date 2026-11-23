CREATE TABLE passkey_credentials (
  owner TEXT PRIMARY KEY CHECK (owner = 'owner'),
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  user_handle TEXT NOT NULL,
  counter INTEGER NOT NULL CHECK (counter >= 0),
  transports TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE auth_challenges (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('register', 'login')),
  challenge TEXT NOT NULL,
  user_handle TEXT,
  setup_hash TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX auth_challenges_expiry ON auth_challenges(expires_at);

CREATE TABLE auth_sessions (
  token_hash TEXT PRIMARY KEY,
  owner TEXT NOT NULL REFERENCES passkey_credentials(owner) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX auth_sessions_expiry ON auth_sessions(expires_at);

CREATE TABLE auth_rate_limits (
  id TEXT PRIMARY KEY CHECK (id = 'options'),
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
