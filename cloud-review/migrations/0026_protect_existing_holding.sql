-- Protection could only ever arrive attached to a purchase. The claim scope
-- below demanded a parent whose own payload was a BUY carrying the stop, and
-- whose confirmed fill covered the shares -- so a holding whose reviewed range
-- had been retired, or one acquired before this app existed, could never be
-- given a stop again by any route. AMZN, MRK and KO sat unprotected for that
-- reason alone, and the only offered remedy was to sell them.
--
-- A protect-a-holding card closes that door differently: it carries a symbol,
-- whole shares and the exact stop, and NO order. It buys nothing and reserves
-- no cash, so what authorizes its stop is not a fill this journal recorded but
-- the broker's own position, re-read in the protective preflight that already
-- refuses to place a stop over shares the account does not freely hold.
DROP TRIGGER trade_protection_claim_scope;
CREATE TRIGGER trade_protection_claim_scope BEFORE INSERT ON trade_protective_orders
WHEN NOT EXISTS(SELECT 1 FROM trade_intents t WHERE t.id=NEW.parent_id AND t.owner=NEW.owner AND t.account_id=NEW.account_id AND t.mode='live'
 AND json_extract(t.approval,'$.decision')='approve' AND json_extract(t.approval,'$.payloadHash')=t.payload_hash
 AND (
  -- A protected new buy: unchanged, including its confirmed-fill requirement.
  (t.client_order_id IS NOT NULL
   AND json_extract(t.payload,'$.order.side')='buy' AND json_extract(t.payload,'$.order.symbol')=NEW.symbol
   AND json_extract(t.payload,'$.protection.stopPrice')=NEW.stop_price AND CAST(t.filled_qty AS INTEGER)>=NEW.to_qty)
  OR
  -- A protect-a-holding card. It is never dispatched, so it never earns a
  -- client order id, and that absence keeps the two branches disjoint: a buy
  -- can never satisfy this one, nor this one the branch above. The whole
  -- approved share count is claimed at once, as a single range from zero,
  -- because there is no partial fill to track -- the shares are already held.
  -- APPROVED, not merely approved: the review window flipping this row to
  -- EXPIRED is what stops an hour-old approval placing a stop days later at a
  -- price the market has long since left behind.
  (t.client_order_id IS NULL AND t.state='APPROVED'
   AND json_extract(t.payload,'$.protect.symbol')=NEW.symbol
   AND json_extract(t.payload,'$.protect.stopPrice')=NEW.stop_price
   AND json_extract(t.payload,'$.protect.takeProfitPrice') IS NEW.take_profit_price
   AND CAST(json_extract(t.payload,'$.protect.qty') AS INTEGER)=NEW.to_qty AND NEW.from_qty=0)
 ))
 OR NEW.from_qty!=COALESCE((SELECT MAX(to_qty) FROM trade_protective_orders WHERE parent_id=NEW.parent_id),0)
 OR EXISTS(SELECT 1 FROM trade_protection_retirements WHERE parent_id=NEW.parent_id)
BEGIN SELECT RAISE(ABORT,'Protective claim exceeds reviewed confirmed fill'); END;

-- A protect card has no order, so the trade push said "undefined" for every
-- field it names. Name the holding being protected instead.
DROP TRIGGER notification_trade_created;
CREATE TRIGGER notification_trade_created AFTER INSERT ON trade_intents WHEN NEW.mode='live' AND NEW.state='PENDING'
BEGIN
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('trade:'||NEW.id,NEW.owner,'trade',NEW.id,
  json_object('tradeIntentId',NEW.id,
   'tradeSymbol',COALESCE(json_extract(NEW.payload,'$.order.symbol'),json_extract(NEW.payload,'$.protect.symbol')),
   'tradeSide',COALESCE(json_extract(NEW.payload,'$.order.side'),CASE WHEN json_extract(NEW.payload,'$.protect.symbol') IS NOT NULL THEN 'protect' END),
   'tradeQty',COALESCE(json_extract(NEW.payload,'$.order.qty'),json_extract(NEW.payload,'$.protect.qty'))),
  CAST(unixepoch(NEW.created_at,'subsec')*1000 AS INTEGER),
  MIN(CAST(unixepoch(NEW.expires_at,'subsec')*1000 AS INTEGER),COALESCE(CAST(unixepoch(json_extract(NEW.evidence,'$.validUntil'),'subsec')*1000 AS INTEGER),CAST(unixepoch(NEW.expires_at,'subsec')*1000 AS INTEGER))));
END;

-- A retirement closes the question for a protect card too, once its stop is
-- terminal. The original required a dispatched order's terminal state, which a
-- card that never dispatches cannot reach until its review window expires.
DROP TRIGGER trade_protection_retirement_scope;
CREATE TRIGGER trade_protection_retirement_scope BEFORE INSERT ON trade_protection_retirements
WHEN NOT EXISTS(SELECT 1 FROM trade_intents WHERE id=NEW.parent_id AND account_id=NEW.account_id AND owner=NEW.owner AND mode='live'
  AND (state IN ('FILLED','CANCELED','EXPIRED','REJECTED')
   OR (client_order_id IS NULL AND state='APPROVED' AND json_extract(payload,'$.protect.symbol') IS NOT NULL)))
 OR EXISTS(SELECT 1 FROM trade_protective_orders WHERE parent_id=NEW.parent_id AND state IN ('CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'))
BEGIN SELECT RAISE(ABORT,'Active protection cannot be retired'); END;
