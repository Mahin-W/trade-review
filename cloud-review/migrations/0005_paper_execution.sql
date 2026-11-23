CREATE TABLE paper_intents (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  account_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode='paper'),
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  approval TEXT,
  approved_at TEXT,
  state TEXT NOT NULL CHECK(state IN ('PENDING','DECLINED','APPROVED','SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED')),
  client_order_id TEXT UNIQUE,
  reserved_cash REAL NOT NULL DEFAULT 0 CHECK(reserved_cash>=0),
  remaining_qty REAL NOT NULL DEFAULT 0 CHECK(remaining_qty>=0),
  filled_qty REAL NOT NULL DEFAULT 0 CHECK(filled_qty>=0),
  broker_order_id TEXT,
  broker_status TEXT,
  reason TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX paper_intents_scope_state ON paper_intents(owner,account_id,mode,state);
