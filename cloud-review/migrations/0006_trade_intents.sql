-- Real review intents are separate from synthetic UI proposals and the legacy
-- paper execution fixture. This table does not enable broker dispatch.
CREATE TABLE trade_intents (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  account_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('live','paper')),
  policy_version TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK(expires_at>created_at),
  approval TEXT CHECK(approval IS NULL OR json_valid(approval)),
  approved_at TEXT,
  state TEXT NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','DECLINED','APPROVED','SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED')),
  client_order_id TEXT UNIQUE,
  reserved_cash REAL NOT NULL DEFAULT 0 CHECK(reserved_cash>=0 AND reserved_cash<=1000000000000),
  remaining_qty REAL NOT NULL DEFAULT 0 CHECK(remaining_qty>=0 AND remaining_qty<=999999999),
  filled_qty REAL NOT NULL DEFAULT 0 CHECK(filled_qty>=0 AND filled_qty<=999999999),
  broker_order_id TEXT,
  broker_status TEXT,
  reason TEXT,
  updated_at TEXT NOT NULL,
  CHECK((approval IS NULL AND approved_at IS NULL) OR
    (approval IS NOT NULL AND approved_at IS NOT NULL AND
     json_extract(approval,'$.payloadHash') IS payload_hash AND
     json_extract(approval,'$.reviewerId') IS owner AND
     json_extract(approval,'$.approvedAt') IS approved_at AND
     json_extract(approval,'$.decision') IN ('approve','decline') AND
     approved_at>=created_at AND approved_at<expires_at)),
  CHECK(state NOT IN ('APPROVED','SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED') OR
    (approval IS NOT NULL AND json_extract(approval,'$.decision') IS 'approve')),
  CHECK(state!='DECLINED' OR (approval IS NOT NULL AND json_extract(approval,'$.decision') IS 'decline')),
  CHECK(state NOT IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED') OR client_order_id IS NOT NULL),
  CHECK(state NOT IN ('PENDING','DECLINED','APPROVED','FILLED','CANCELED','EXPIRED','REJECTED') OR
    (reserved_cash=0 AND remaining_qty=0)),
  CHECK(state NOT IN ('PENDING','APPROVED','DECLINED') OR (client_order_id IS NULL AND filled_qty=0))
);
CREATE INDEX trade_intents_owner_scope ON trade_intents(owner,account_id,mode,created_at DESC,id DESC);
-- An account is the lock scope, even when multiple owner identities exist.
CREATE UNIQUE INDEX trade_intents_one_active_account ON trade_intents(account_id,mode)
  WHERE state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED');

CREATE TRIGGER trade_intents_immutable BEFORE UPDATE ON trade_intents
WHEN NEW.id IS NOT OLD.id OR NEW.owner IS NOT OLD.owner OR NEW.account_id IS NOT OLD.account_id OR
  NEW.mode IS NOT OLD.mode OR NEW.policy_version IS NOT OLD.policy_version OR NEW.payload IS NOT OLD.payload OR
  NEW.payload_hash IS NOT OLD.payload_hash OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at OR
  (OLD.approval IS NOT NULL AND (NEW.approval IS NOT OLD.approval OR NEW.approved_at IS NOT OLD.approved_at)) OR
  (OLD.client_order_id IS NOT NULL AND NEW.client_order_id IS NOT OLD.client_order_id) OR
  (OLD.broker_order_id IS NOT NULL AND NEW.broker_order_id IS NOT OLD.broker_order_id)
BEGIN SELECT RAISE(ABORT,'Trade intent reviewed envelope and identities are immutable'); END;

CREATE TRIGGER trade_intents_state_machine BEFORE UPDATE ON trade_intents
WHEN NOT (
  (OLD.state='PENDING' AND NEW.state IN ('APPROVED','DECLINED','EXPIRED')) OR
  (OLD.state='APPROVED' AND NEW.state IN ('SUBMITTING','EXPIRED')) OR
  (OLD.state='SUBMITTING' AND NEW.state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED')) OR
  (OLD.state IN ('UNKNOWN','ACKNOWLEDGED') AND NEW.state IN ('UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED')) OR
  (OLD.state='PARTIALLY_FILLED' AND NEW.state IN ('UNKNOWN','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED'))
) OR NEW.updated_at<OLD.updated_at OR NEW.filled_qty<OLD.filled_qty OR
  (NEW.state='ACKNOWLEDGED' AND NEW.filled_qty>0) OR
  (NEW.state='UNKNOWN' AND (NEW.reserved_cash<OLD.reserved_cash OR NEW.remaining_qty<OLD.remaining_qty))
BEGIN SELECT RAISE(ABORT,'Trade intent state cannot regress or release uncertain reservation'); END;
