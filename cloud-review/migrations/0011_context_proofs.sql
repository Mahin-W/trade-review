CREATE TABLE trade_context_proofs (
 id TEXT PRIMARY KEY,owner TEXT NOT NULL,account_id TEXT NOT NULL,mode TEXT NOT NULL CHECK(mode='live'),
 policy_version TEXT NOT NULL,context TEXT NOT NULL CHECK(json_valid(context)),evidence TEXT NOT NULL CHECK(json_valid(evidence)),
 issued_at INTEGER NOT NULL,create_before INTEGER NOT NULL,valid_until INTEGER NOT NULL,
 CHECK(create_before=issued_at+120000 AND valid_until=issued_at+900000)
);
CREATE INDEX trade_context_scope ON trade_context_proofs(owner,account_id,mode,policy_version,issued_at);
CREATE TRIGGER trade_context_immutable BEFORE UPDATE ON trade_context_proofs
BEGIN SELECT RAISE(ABORT,'Context proofs are immutable'); END;
ALTER TABLE trade_intents ADD COLUMN evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence));
CREATE TRIGGER trade_intent_evidence_immutable BEFORE UPDATE ON trade_intents WHEN NEW.evidence IS NOT OLD.evidence
BEGIN SELECT RAISE(ABORT,'Reviewed evidence is immutable'); END;
CREATE TRIGGER trade_intent_proof_required BEFORE UPDATE ON trade_intents
WHEN NEW.mode='live' AND ((OLD.state='PENDING' AND NEW.state='APPROVED') OR (OLD.state='APPROVED' AND NEW.state='SUBMITTING'))
 AND (NEW.evidence IS NULL OR json_extract(NEW.evidence,'$.validUntil')<=NEW.updated_at)
BEGIN SELECT RAISE(ABORT,'A current immutable context proof is required'); END;
