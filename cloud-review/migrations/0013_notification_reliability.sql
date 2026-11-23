CREATE TABLE notification_events (
 id TEXT PRIMARY KEY,owner TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN('research','trade','order','health')),
 subject TEXT NOT NULL DEFAULT '',payload TEXT NOT NULL CHECK(json_valid(payload)),
 created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
 completed_at INTEGER,next_attempt INTEGER NOT NULL DEFAULT 0,lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX notification_pending ON notification_events(completed_at,next_attempt,created_at);
CREATE TABLE notification_deliveries (
 event_id TEXT NOT NULL REFERENCES notification_events(id) ON DELETE CASCADE,subscription_id TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN('pending','accepted','removed','expired')),
 attempts INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL DEFAULT 0,accepted_at INTEGER,
 stage TEXT,status INTEGER,code TEXT,PRIMARY KEY(event_id,subscription_id)
);
CREATE INDEX notification_delivery_due ON notification_deliveries(event_id,state,next_attempt);
CREATE TRIGGER notification_device_enrolled AFTER INSERT ON subscriptions
BEGIN UPDATE notification_events SET next_attempt=0 WHERE owner=NEW.owner AND completed_at IS NULL; END;
ALTER TABLE health_push_attempts ADD COLUMN failures TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(failures));
ALTER TABLE health_monitoring ADD COLUMN protection_started_at INTEGER;
CREATE INDEX health_observations_failure ON health_observations(ok,last_attempt);
CREATE TABLE backup_readiness (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),checked_at INTEGER NOT NULL,signing_ready INTEGER NOT NULL CHECK(signing_ready IN(0,1)),
 subscription_count INTEGER NOT NULL CHECK(subscription_count BETWEEN 0 AND 5),last_push TEXT CHECK(last_push IS NULL OR json_valid(last_push))
);
CREATE TABLE operational_readiness(singleton INTEGER PRIMARY KEY CHECK(singleton=1),checked_at INTEGER NOT NULL,payload TEXT NOT NULL CHECK(json_valid(payload)));
CREATE TRIGGER notification_research_created AFTER INSERT ON research_reports
BEGIN
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('research:'||NEW.id,NEW.owner,'research',NEW.id,json_object('researchId',NEW.id),NEW.created_at,NEW.created_at+21600000);
END;
CREATE TRIGGER notification_trade_created AFTER INSERT ON trade_intents WHEN NEW.mode='live' AND NEW.state='PENDING'
BEGIN
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('trade:'||NEW.id,NEW.owner,'trade',NEW.id,json_object('tradeIntentId',NEW.id),CAST(unixepoch(NEW.created_at,'subsec')*1000 AS INTEGER),MIN(CAST(unixepoch(NEW.expires_at,'subsec')*1000 AS INTEGER),COALESCE(CAST(unixepoch(json_extract(NEW.evidence,'$.validUntil'),'subsec')*1000 AS INTEGER),CAST(unixepoch(NEW.expires_at,'subsec')*1000 AS INTEGER))));
END;
CREATE TRIGGER notification_order_state AFTER UPDATE ON trade_intents
WHEN NEW.mode='live' AND NEW.state IN('ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED')
 AND (NEW.state IS NOT OLD.state OR (NEW.state='PARTIALLY_FILLED' AND NEW.filled_qty>OLD.filled_qty))
 AND (NEW.client_order_id IS NOT NULL OR NEW.state='REJECTED')
BEGIN
 UPDATE notification_events SET completed_at=CAST(unixepoch(NEW.updated_at,'subsec')*1000 AS INTEGER)
 WHERE kind='order' AND subject=NEW.id AND completed_at IS NULL;
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('order:'||NEW.id||':'||NEW.state||':'||NEW.filled_qty,NEW.owner,'order',NEW.id,json_object('tradeIntentId',NEW.id,'tradeState',NEW.state),CAST(unixepoch(NEW.updated_at,'subsec')*1000 AS INTEGER),CAST(unixepoch(NEW.updated_at,'subsec')*1000 AS INTEGER)+86400000);
END;
CREATE TRIGGER notification_trade_decided AFTER UPDATE ON trade_intents WHEN OLD.state='PENDING' AND NEW.state!='PENDING'
BEGIN
 UPDATE notification_events SET completed_at=CAST(unixepoch(NEW.updated_at,'subsec')*1000 AS INTEGER)
 WHERE id='trade:'||NEW.id AND completed_at IS NULL;
END;
CREATE TRIGGER notification_health_created AFTER INSERT ON health_incidents WHEN NEW.resolved_at IS NULL
BEGIN
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('health:'||NEW.id||':'||NEW.generation,'owner','health',NEW.id,json_object('healthAlertId',NEW.id,'healthState','problem','healthComponent',NEW.component),NEW.last_seen,NEW.last_seen+21600000);
END;
CREATE TRIGGER notification_health_transition AFTER UPDATE ON health_incidents WHEN NEW.generation!=OLD.generation
BEGIN
 UPDATE notification_events SET completed_at=NEW.last_seen WHERE kind='health' AND subject=NEW.id AND completed_at IS NULL;
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('health:'||NEW.id||':'||NEW.generation,'owner','health',NEW.id,json_object('healthAlertId',NEW.id,'healthState',CASE WHEN NEW.resolved_at IS NULL THEN 'problem' ELSE 'recovered' END,'healthComponent',NEW.component),NEW.last_seen,NEW.last_seen+21600000);
END;
-- Preserve active alerts that the old dispatcher never fully accepted. The
-- old schema had no per-device receipts, so this one bounded handoff may repeat
-- an accepted device's generic alert rather than silently lose a failed one.
INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
SELECT 'health:'||id||':'||generation,'owner','health',id,
 json_object('healthAlertId',id,'healthState','problem','healthComponent',component),
 CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER)+21600000
FROM health_incidents WHERE resolved_at IS NULL AND (notified_generation<generation OR failed>0);
