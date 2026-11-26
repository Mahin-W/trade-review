-- A reviewed resting order is one GTC limit order the owner approved exactly
-- once and the broker then holds until it fills, the owner cancels it, or this
-- app cancels it at the owner-approved hard expiry. The new authority is only
-- that a fill may land on a later session; the order's terms stay immutable.
--
-- Two columns carry the expiry. payload.restUntil is Claude's proposal and is
-- inside the hashed envelope, so it cannot be altered after drafting. The
-- rest_until column is the owner's decision, written once as part of approval
-- and bound into the approval record, so an edited expiry is still exactly
-- what the owner signed for rather than what the model asked for.
ALTER TABLE trade_intents ADD COLUMN resting INTEGER NOT NULL DEFAULT 0 CHECK(resting IN (0,1));
ALTER TABLE trade_intents ADD COLUMN rest_until TEXT;
-- First observed fill time. The resting allowance is charged to the Eastern day
-- a fill actually lands on, which for a resting order is not its approval day.
-- Recorded for every order so the two paths share one definition of fill day.
ALTER TABLE trade_intents ADD COLUMN filled_at TEXT;

-- The single-active-order lock is what makes one cash reservation safe without
-- a transaction across the broker. It still applies in full to same-session day
-- orders. A resting order is excluded from it because its cash or shares are
-- reserved by the broker itself for as long as it is open: Alpaca nets an open
-- limit buy out of non_marginable_buying_power and an open sell out of
-- qty_available, and both are what the risk check already reads. Dispatch stays
-- serialized regardless, because entering SUBMITTING still requires that no
-- other order of either kind is mid-flight.
DROP INDEX trade_intents_one_active_account;
CREATE UNIQUE INDEX trade_intents_one_active_day ON trade_intents(account_id,mode)
  WHERE resting=0 AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED');
CREATE INDEX trade_intents_resting_scope ON trade_intents(account_id,mode,state)
  WHERE resting=1;

-- A resting row must declare itself consistently with its own hashed payload,
-- and may not arrive carrying an owner decision it has not received yet.
CREATE TRIGGER trade_resting_shape BEFORE INSERT ON trade_intents
WHEN (NEW.resting=1)!=(json_extract(NEW.payload,'$.order.timeInForce')='gtc')
  OR (NEW.resting=1 AND json_extract(NEW.payload,'$.restUntil') IS NULL)
  OR (NEW.resting=0 AND json_extract(NEW.payload,'$.restUntil') IS NOT NULL)
  OR NEW.rest_until IS NOT NULL
  OR NEW.filled_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'resting_shape'); END;

-- The hard expiry is written once, with the approval, and never afterwards.
-- Ten days is the ceiling: long enough to be worth resting, short enough that
-- an order cannot outlive the reasoning that produced it by an entire quarter.
CREATE TRIGGER trade_resting_expiry BEFORE UPDATE ON trade_intents
WHEN NEW.resting IS NOT OLD.resting
  OR (OLD.rest_until IS NOT NULL AND NEW.rest_until IS NOT OLD.rest_until)
  OR (OLD.rest_until IS NULL AND NEW.rest_until IS NOT NULL AND NOT (
       OLD.state='PENDING' AND NEW.state='APPROVED' AND NEW.resting=1
       AND NEW.approved_at IS NOT NULL
       AND json_extract(NEW.approval,'$.restUntil') IS NEW.rest_until
       AND NEW.rest_until>NEW.approved_at
       AND julianday(NEW.rest_until)-julianday(NEW.approved_at)<=10))
  OR (NEW.resting=1 AND NEW.state='SUBMITTING' AND NEW.rest_until IS NULL)
  OR (NEW.resting=0 AND NEW.rest_until IS NOT NULL)
  OR (OLD.filled_at IS NOT NULL AND NEW.filled_at IS NOT OLD.filled_at)
  -- Required only where it is load-bearing. The resting allowance is charged to
  -- the day a fill lands, so a resting fill without its time is unaccountable.
  -- Same-session rows and rows that predate this migration keep their old
  -- shape, and an existing filled row stays updatable for reconciliation.
  OR (NEW.resting=1 AND NEW.filled_at IS NULL AND NEW.filled_qty>0)
BEGIN SELECT RAISE(ABORT,'Resting expiry and fill time are written once with their approval'); END;

-- The resting allowance bounds the money; this bounds the bookkeeping, so a
-- bounded journal read can never silently omit an open order.
CREATE TRIGGER trade_resting_pool_limit BEFORE UPDATE ON trade_intents
WHEN NEW.resting=1 AND NEW.state='SUBMITTING' AND OLD.state='APPROVED'
 AND (SELECT COUNT(*) FROM trade_intents
      WHERE account_id=NEW.account_id AND mode=NEW.mode AND resting=1 AND id!=NEW.id
        AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'))>=5
BEGIN SELECT RAISE(ABORT,'resting_pool_limit'); END;
