-- A short's buy-stop hangs from its short card exactly as a long's sell-stop
-- hangs from its buy: the same approval, the same exact trigger, the same
-- confirmed-fill ceiling on the shares it may cover. Only the side list widens.
-- The take-profit column is left unconstrained here as before; the application
-- refuses a take-profit on a short (protectedShort accepts four keys only).
DROP TRIGGER trade_protection_claim_scope;
CREATE TRIGGER trade_protection_claim_scope BEFORE INSERT ON trade_protective_orders
WHEN NOT EXISTS(SELECT 1 FROM trade_intents t WHERE t.id=NEW.parent_id AND t.owner=NEW.owner AND t.account_id=NEW.account_id AND t.mode='live'
 AND json_extract(t.approval,'$.decision')='approve' AND json_extract(t.approval,'$.payloadHash')=t.payload_hash
 AND (
  (t.client_order_id IS NOT NULL
   AND json_extract(t.payload,'$.order.side') IN ('buy','short') AND json_extract(t.payload,'$.order.symbol')=NEW.symbol
   AND json_extract(t.payload,'$.protection.stopPrice')=NEW.stop_price AND CAST(t.filled_qty AS INTEGER)>=NEW.to_qty
   AND (json_extract(t.payload,'$.order.side')='buy' OR NEW.take_profit_price IS NULL))
  OR
  (t.client_order_id IS NULL AND t.state='APPROVED'
   AND json_extract(t.payload,'$.protect.symbol')=NEW.symbol
   AND json_extract(t.payload,'$.protect.stopPrice')=NEW.stop_price
   AND json_extract(t.payload,'$.protect.takeProfitPrice') IS NEW.take_profit_price
   AND CAST(json_extract(t.payload,'$.protect.qty') AS INTEGER)=NEW.to_qty AND NEW.from_qty=0)
 ))
 OR NEW.from_qty!=COALESCE((SELECT MAX(to_qty) FROM trade_protective_orders WHERE parent_id=NEW.parent_id),0)
 OR EXISTS(SELECT 1 FROM trade_protection_retirements WHERE parent_id=NEW.parent_id)
BEGIN SELECT RAISE(ABORT,'Protective claim exceeds reviewed confirmed fill'); END;
