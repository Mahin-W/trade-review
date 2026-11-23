CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  payload TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','declined','expired')),
  decided_at INTEGER
);
CREATE UNIQUE INDEX one_pending_per_owner ON proposals(owner) WHERE status='pending';
CREATE INDEX proposals_owner_date ON proposals(owner, created_at DESC);
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  subscription TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(owner, endpoint)
);
CREATE INDEX subscriptions_owner ON subscriptions(owner);
