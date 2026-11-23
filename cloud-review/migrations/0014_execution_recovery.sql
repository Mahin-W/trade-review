-- Saved review payloads, hashes, approvals and deadlines remain unchanged.
ALTER TABLE trade_intents ADD COLUMN dispatch_started_at TEXT;
ALTER TABLE trade_intents ADD COLUMN filled_average_price TEXT;
ALTER TABLE trade_intents ADD COLUMN filled_notional_cents TEXT;
-- Legacy claims have no pre-dispatch fence evidence. Treat them as attempted.
-- Do not update terminal rows: their existing state-machine trigger is retained.
UPDATE trade_intents SET dispatch_started_at=updated_at
 WHERE client_order_id IS NOT NULL AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED');
CREATE TRIGGER trade_dispatch_immutable BEFORE UPDATE ON trade_intents
WHEN OLD.dispatch_started_at IS NOT NULL AND NEW.dispatch_started_at IS NOT OLD.dispatch_started_at
BEGIN SELECT RAISE(ABORT,'Dispatch evidence cannot be cleared'); END;
CREATE TABLE trade_execution_audits (
 id TEXT PRIMARY KEY, intent_id TEXT NOT NULL REFERENCES trade_intents(id), account_id TEXT NOT NULL,
 owner TEXT NOT NULL, observed_at TEXT NOT NULL, observation TEXT NOT NULL CHECK(json_valid(observation)),
 discrepancy INTEGER NOT NULL CHECK(discrepancy IN (0,1)), notional_cents TEXT,
 UNIQUE(intent_id,observation)
);
CREATE INDEX trade_execution_audits_scope ON trade_execution_audits(account_id,intent_id,observed_at);
CREATE TRIGGER trade_execution_audits_immutable BEFORE UPDATE ON trade_execution_audits
BEGIN SELECT RAISE(ABORT,'Execution audit is immutable'); END;
CREATE TRIGGER trade_execution_audits_no_delete BEFORE DELETE ON trade_execution_audits
BEGIN SELECT RAISE(ABORT,'Execution audit is immutable'); END;
CREATE TABLE trade_execution_audit_checks (
 intent_id TEXT PRIMARY KEY REFERENCES trade_intents(id), checked_at TEXT NOT NULL
);
CREATE TABLE trade_operator_actions (
 id TEXT PRIMARY KEY,account_id TEXT NOT NULL,owner TEXT NOT NULL,intent_id TEXT,
 action TEXT NOT NULL,note TEXT NOT NULL,payload_hash TEXT,created_at TEXT NOT NULL
);
CREATE TRIGGER trade_operator_actions_immutable BEFORE UPDATE ON trade_operator_actions
BEGIN SELECT RAISE(ABORT,'Operator audit is immutable'); END;
CREATE TRIGGER trade_operator_actions_no_delete BEFORE DELETE ON trade_operator_actions
BEGIN SELECT RAISE(ABORT,'Operator audit is immutable'); END;
CREATE TABLE live_trading_controls (
 account_id TEXT PRIMARY KEY,paused INTEGER NOT NULL CHECK(paused IN (0,1)),reason TEXT NOT NULL,updated_at TEXT NOT NULL
);
CREATE TRIGGER notification_execution_discrepancy AFTER INSERT ON trade_execution_audits WHEN NEW.discrepancy=1
BEGIN
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('execution-audit:'||NEW.id,'owner','health',NEW.id,json_object('healthAlertId',NEW.id,'healthState','problem','healthComponent','reconciliation'),CAST(unixepoch(NEW.observed_at,'subsec')*1000 AS INTEGER),CAST(unixepoch(NEW.observed_at,'subsec')*1000 AS INTEGER)+21600000);
END;
CREATE TRIGGER notification_execution_acknowledged AFTER INSERT ON trade_operator_actions WHEN NEW.action='acknowledge_discrepancy'
BEGIN
 UPDATE notification_events SET completed_at=CAST(unixepoch(NEW.created_at,'subsec')*1000 AS INTEGER)
 WHERE id='execution-audit:'||substr(NEW.id,7) AND completed_at IS NULL;
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('execution-audit-resolved:'||NEW.id,'owner','health',substr(NEW.id,7),json_object('healthAlertId',substr(NEW.id,7),'healthState','recovered','healthComponent','reconciliation'),CAST(unixepoch(NEW.created_at,'subsec')*1000 AS INTEGER),CAST(unixepoch(NEW.created_at,'subsec')*1000 AS INTEGER)+21600000);
END;
