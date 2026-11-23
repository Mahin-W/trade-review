-- Preserve every saved proof, card and deadline. Only newly minted proofs gain
-- the one-hour review window; context creation still expires after two minutes.
CREATE TABLE trade_context_proofs_new (
 id TEXT PRIMARY KEY,owner TEXT NOT NULL,account_id TEXT NOT NULL,mode TEXT NOT NULL CHECK(mode='live'),
 policy_version TEXT NOT NULL,context TEXT NOT NULL CHECK(json_valid(context)),evidence TEXT NOT NULL CHECK(json_valid(evidence)),
 issued_at INTEGER NOT NULL,create_before INTEGER NOT NULL,valid_until INTEGER NOT NULL,
 CHECK(create_before=issued_at+120000 AND valid_until-issued_at IN (900000,1800000,3600000))
);
INSERT INTO trade_context_proofs_new
 (id,owner,account_id,mode,policy_version,context,evidence,issued_at,create_before,valid_until)
 SELECT id,owner,account_id,mode,policy_version,context,evidence,issued_at,create_before,valid_until
 FROM trade_context_proofs;
DROP TABLE trade_context_proofs;
ALTER TABLE trade_context_proofs_new RENAME TO trade_context_proofs;
CREATE INDEX trade_context_scope ON trade_context_proofs(owner,account_id,mode,policy_version,issued_at);
CREATE TRIGGER trade_context_immutable BEFORE UPDATE ON trade_context_proofs
BEGIN SELECT RAISE(ABORT,'Context proofs are immutable'); END;
