-- Additive owner recovery: existing enrolled key and sessions remain valid.
CREATE TABLE passkey_backups (
  credential_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL REFERENCES passkey_credentials(owner) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  user_handle TEXT NOT NULL,
  counter INTEGER NOT NULL CHECK(counter>=0),
  transports TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX passkey_backups_owner ON passkey_backups(owner);
CREATE TABLE auth_recovery (
  owner TEXT PRIMARY KEY REFERENCES passkey_credentials(owner) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  claim_id TEXT
);
-- Existing installations begin at generation zero, keeping their enrolled key
-- and current sessions valid. Every global invalidation advances this fence.
CREATE TABLE auth_security (
 owner TEXT PRIMARY KEY CHECK(owner='owner'),generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0),mutation_id TEXT
);
INSERT INTO auth_security(owner,generation) VALUES('owner',0);
ALTER TABLE auth_sessions ADD COLUMN generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0);
ALTER TABLE auth_challenges ADD COLUMN generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0);
CREATE TRIGGER auth_security_monotonic BEFORE UPDATE ON auth_security
WHEN NEW.owner IS NOT OLD.owner OR NEW.generation<OLD.generation
BEGIN SELECT RAISE(ABORT,'Authentication generation cannot regress'); END;
