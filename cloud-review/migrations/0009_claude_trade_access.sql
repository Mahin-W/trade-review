-- The authenticated phone owner controls this opt-in. The research bearer
-- never gains access merely because this migration or new tools are deployed.
CREATE TABLE claude_trade_access (
  owner TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0)
);

-- An intent and its receipt are inserted in the same D1 transaction. Keeping
-- these immutable preserves retry identity even after approval or expiry.
CREATE TABLE claude_trade_receipts (
  owner TEXT NOT NULL,
  account_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode='live'),
  request_key TEXT NOT NULL CHECK(length(request_key) BETWEEN 1 AND 80),
  payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
  intent_id TEXT NOT NULL UNIQUE REFERENCES trade_intents(id),
  PRIMARY KEY(owner,account_id,mode,request_key)
);
CREATE TRIGGER claude_trade_receipt_scope BEFORE INSERT ON claude_trade_receipts
WHEN NOT EXISTS(SELECT 1 FROM trade_intents WHERE id=NEW.intent_id AND owner=NEW.owner AND
  account_id=NEW.account_id AND mode=NEW.mode)
BEGIN SELECT RAISE(ABORT,'Trade receipt must match its intent scope'); END;
CREATE TRIGGER claude_trade_receipt_immutable BEFORE UPDATE ON claude_trade_receipts
BEGIN SELECT RAISE(ABORT,'Trade proposal receipts are immutable'); END;
CREATE TRIGGER claude_trade_receipt_keep_identity BEFORE DELETE ON claude_trade_receipts
BEGIN SELECT RAISE(ABORT,'Trade proposal retry identity cannot be removed'); END;
