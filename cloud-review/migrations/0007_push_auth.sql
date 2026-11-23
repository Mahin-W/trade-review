-- Shared across Worker instances. Never store VAPID private keys here.
-- The authorization header is a signed, scoped, expiring bearer credential;
-- this internal table must not be exposed through an inbox or diagnostics API.
CREATE TABLE push_auth_cache (
  cache_key TEXT PRIMARY KEY CHECK(length(cache_key)=64 AND cache_key NOT GLOB '*[^0-9a-f]*'),
  authorization TEXT NOT NULL CHECK(length(authorization)<=4096),
  issued_at INTEGER NOT NULL CHECK(issued_at>=0),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
  refresh_after INTEGER NOT NULL CHECK(refresh_after>created_at AND refresh_after<expires_at)
);
