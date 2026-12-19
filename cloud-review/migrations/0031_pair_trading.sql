-- Open pair trades. A pair is one short leg plus one long leg opened together;
-- these rows say which shares belong to the pair sleeve so risk checks and
-- execution can keep them apart from the day-trading sleeve. Pair-owned
-- quantity of a symbol is min(held, sum of qty over its non-CLOSED rows).
CREATE TABLE pair_positions(
 id TEXT PRIMARY KEY,
 account_id TEXT NOT NULL,
 watchlist_id TEXT NOT NULL,
 parent_intent_id TEXT NOT NULL UNIQUE,
 leg1_intent_id TEXT,
 leg2_intent_id TEXT,
 short_symbol TEXT NOT NULL,
 long_symbol TEXT NOT NULL,
 short_qty TEXT NOT NULL,
 long_qty TEXT NOT NULL,
 short_filled_qty TEXT NOT NULL DEFAULT '0',
 long_filled_qty TEXT NOT NULL DEFAULT '0',
 state TEXT NOT NULL CHECK(state IN ('OPENING','OPEN','ORPHAN_SHORT','DRIFT','CLOSING','CLOSED')),
 reason TEXT,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 CHECK(short_symbol<>long_symbol)
);
CREATE INDEX pair_positions_account_state ON pair_positions(account_id,state);
CREATE INDEX pair_positions_leg1 ON pair_positions(leg1_intent_id);
CREATE INDEX pair_positions_leg2 ON pair_positions(leg2_intent_id);
