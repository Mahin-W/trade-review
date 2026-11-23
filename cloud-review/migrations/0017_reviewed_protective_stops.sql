-- Separate, preauthorized stop children; the original entry payload/approval
-- and all legacy native orders remain unchanged.
CREATE TABLE trade_protective_orders (
 id TEXT PRIMARY KEY,parent_id TEXT NOT NULL REFERENCES trade_intents(id),owner TEXT NOT NULL,account_id TEXT NOT NULL,
 from_qty INTEGER NOT NULL CHECK(from_qty>=0),to_qty INTEGER NOT NULL CHECK(to_qty>from_qty AND to_qty<=999999999),
 qty INTEGER NOT NULL CHECK(qty=to_qty-from_qty),symbol TEXT NOT NULL,stop_price TEXT NOT NULL,
 client_order_id TEXT NOT NULL UNIQUE,state TEXT NOT NULL CHECK(state IN ('CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED')),
 dispatch_started_at TEXT,broker_order_id TEXT,broker_status TEXT,reason TEXT,
 filled_qty REAL NOT NULL DEFAULT 0 CHECK(filled_qty>=0 AND filled_qty<=qty),reserved_qty REAL NOT NULL CHECK(reserved_qty>=0 AND reserved_qty<=qty),
 filled_average_price TEXT,filled_notional_cents TEXT NOT NULL DEFAULT '0',last_fill_at TEXT,
 created_at TEXT NOT NULL,updated_at TEXT NOT NULL,last_checked_at TEXT NOT NULL,
 UNIQUE(parent_id,from_qty),UNIQUE(parent_id,to_qty),
 CHECK(state NOT IN ('FILLED','CANCELED','EXPIRED','REJECTED') OR reserved_qty=0),
 CHECK(state!='FILLED' OR filled_qty=qty)
);
CREATE INDEX trade_protection_scope ON trade_protective_orders(account_id,state,last_checked_at);
CREATE TABLE trade_protection_retirements (
 parent_id TEXT PRIMARY KEY REFERENCES trade_intents(id),account_id TEXT NOT NULL,owner TEXT NOT NULL,closed_at TEXT NOT NULL,reason TEXT NOT NULL
);
CREATE TRIGGER trade_protection_claim_scope BEFORE INSERT ON trade_protective_orders
WHEN NOT EXISTS(SELECT 1 FROM trade_intents t WHERE t.id=NEW.parent_id AND t.owner=NEW.owner AND t.account_id=NEW.account_id AND t.mode='live'
 AND t.client_order_id IS NOT NULL AND json_extract(t.approval,'$.decision')='approve' AND json_extract(t.approval,'$.payloadHash')=t.payload_hash
 AND json_extract(t.payload,'$.order.side')='buy' AND json_extract(t.payload,'$.order.symbol')=NEW.symbol
 AND json_extract(t.payload,'$.protection.stopPrice')=NEW.stop_price AND CAST(t.filled_qty AS INTEGER)>=NEW.to_qty)
 OR NEW.from_qty!=COALESCE((SELECT MAX(to_qty) FROM trade_protective_orders WHERE parent_id=NEW.parent_id),0)
 OR EXISTS(SELECT 1 FROM trade_protection_retirements WHERE parent_id=NEW.parent_id)
BEGIN SELECT RAISE(ABORT,'Protective claim exceeds reviewed confirmed fill'); END;
CREATE TRIGGER trade_protection_immutable BEFORE UPDATE ON trade_protective_orders
WHEN NEW.id IS NOT OLD.id OR NEW.parent_id IS NOT OLD.parent_id OR NEW.owner IS NOT OLD.owner OR NEW.account_id IS NOT OLD.account_id
 OR NEW.from_qty IS NOT OLD.from_qty OR NEW.to_qty IS NOT OLD.to_qty OR NEW.qty IS NOT OLD.qty OR NEW.symbol IS NOT OLD.symbol
 OR NEW.stop_price IS NOT OLD.stop_price OR NEW.client_order_id IS NOT OLD.client_order_id OR NEW.created_at IS NOT OLD.created_at
 OR (OLD.dispatch_started_at IS NOT NULL AND NEW.dispatch_started_at IS NOT OLD.dispatch_started_at)
 OR (OLD.broker_order_id IS NOT NULL AND NEW.broker_order_id IS NOT OLD.broker_order_id)
BEGIN SELECT RAISE(ABORT,'Reviewed protective order is immutable'); END;
CREATE TRIGGER trade_protection_monotonic BEFORE UPDATE ON trade_protective_orders
WHEN OLD.state IN ('FILLED','CANCELED','EXPIRED','REJECTED') OR NEW.updated_at<OLD.updated_at OR NEW.last_checked_at<OLD.last_checked_at
 OR NEW.filled_qty<OLD.filled_qty OR CAST(NEW.filled_notional_cents AS INTEGER)<CAST(OLD.filled_notional_cents AS INTEGER)
 OR (NEW.state='UNKNOWN' AND NEW.reserved_qty<OLD.reserved_qty)
 OR (NEW.state='CLAIMED' AND OLD.state!='CLAIMED')
 OR (NEW.state='ACKNOWLEDGED' AND (OLD.state='PARTIALLY_FILLED' OR NEW.filled_qty>0))
BEGIN SELECT RAISE(ABORT,'Protective state cannot regress'); END;
CREATE TRIGGER trade_protection_retirement_immutable BEFORE UPDATE ON trade_protection_retirements
BEGIN SELECT RAISE(ABORT,'Protection retirement is immutable'); END;
CREATE TRIGGER trade_protection_retirement_scope BEFORE INSERT ON trade_protection_retirements
WHEN NOT EXISTS(SELECT 1 FROM trade_intents WHERE id=NEW.parent_id AND account_id=NEW.account_id AND owner=NEW.owner AND mode='live' AND state IN ('FILLED','CANCELED','EXPIRED','REJECTED'))
 OR EXISTS(SELECT 1 FROM trade_protective_orders WHERE parent_id=NEW.parent_id AND state IN ('CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'))
BEGIN SELECT RAISE(ABORT,'Active protection cannot be retired'); END;

CREATE TRIGGER trade_protection_no_delete BEFORE DELETE ON trade_protective_orders
BEGIN SELECT RAISE(ABORT,'Reviewed protective history cannot be deleted'); END;
CREATE TRIGGER trade_protection_retirement_no_delete BEFORE DELETE ON trade_protection_retirements
BEGIN SELECT RAISE(ABORT,'Protection retirement cannot be deleted'); END;
-- Serialize account-wide protective preflights across processes, not just the
-- stable child client ID. Expired leases never authorize a late dispatch.
CREATE TABLE trade_protection_lease(account_id TEXT PRIMARY KEY,token TEXT NOT NULL,expires_at INTEGER NOT NULL);
-- A protective sell is distinct from its original reviewed buy. Lifecycle
-- events are committed with the child state, never inferred from push delivery.
CREATE TRIGGER notification_protection_state AFTER UPDATE ON trade_protective_orders
WHEN NEW.state IN('ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED') AND NEW.state IS NOT OLD.state
BEGIN
 UPDATE notification_events SET completed_at=CAST(unixepoch(NEW.updated_at,'subsec')*1000 AS INTEGER)
 WHERE kind='order' AND subject=NEW.id AND json_extract(payload,'$.protectionId')=NEW.id AND completed_at IS NULL
 AND id!='protection:'||NEW.id||':'||NEW.state;
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('protection:'||NEW.id||':'||NEW.state,NEW.owner,'order',NEW.id,
  json_object('tradeIntentId',NEW.parent_id,'protectionId',NEW.id,'protectionState',NEW.state),
  CAST(unixepoch(NEW.updated_at,'subsec')*1000 AS INTEGER),CAST(unixepoch(NEW.updated_at,'subsec')*1000 AS INTEGER)+86400000);
END;
-- Scheduling fairness only; this cursor contains no order authorization.
CREATE TABLE trade_protection_work(account_id TEXT PRIMARY KEY,last_kind TEXT NOT NULL CHECK(last_kind IN('range','reconcile')),updated_at INTEGER NOT NULL);
