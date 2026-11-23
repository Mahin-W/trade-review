CREATE TABLE live_trading_activation (
  account_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  activated_at TEXT NOT NULL,
  PRIMARY KEY(account_id, policy_version)
);

-- The first equity reference persists through restarts and policy changes.
CREATE TABLE live_daily_reference (
  account_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode='live'),
  trading_date TEXT NOT NULL,
  reference_equity TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  PRIMARY KEY(account_id, mode, trading_date)
);

CREATE UNIQUE INDEX live_pending_content ON trade_intents
  (owner,account_id,mode,policy_version,payload)
  WHERE mode='live' AND state='PENDING';

-- Atomic admission across simultaneous requests, rather than a read/count race.
CREATE TRIGGER live_pending_limit BEFORE INSERT ON trade_intents
WHEN NEW.mode='live' AND NEW.state='PENDING'
 AND (SELECT COUNT(*) FROM trade_intents
      WHERE account_id=NEW.account_id AND mode=NEW.mode AND state='PENDING'
        AND expires_at>NEW.created_at)>=10
BEGIN SELECT RAISE(ABORT,'live_pending_limit'); END;
