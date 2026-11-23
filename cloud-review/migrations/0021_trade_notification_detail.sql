-- A trade push previously carried only the intent id, so the phone alert could
-- not say what it was for. Carry the reviewed symbol, side and quantity so the
-- notification names the trade. These come from the saved payload itself; no
-- price, account value or holding information is included.
DROP TRIGGER notification_trade_created;
CREATE TRIGGER notification_trade_created AFTER INSERT ON trade_intents WHEN NEW.mode='live' AND NEW.state='PENDING'
BEGIN
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 VALUES('trade:'||NEW.id,NEW.owner,'trade',NEW.id,
  json_object('tradeIntentId',NEW.id,
   'tradeSymbol',json_extract(NEW.payload,'$.order.symbol'),
   'tradeSide',json_extract(NEW.payload,'$.order.side'),
   'tradeQty',json_extract(NEW.payload,'$.order.qty')),
  CAST(unixepoch(NEW.created_at,'subsec')*1000 AS INTEGER),
  MIN(CAST(unixepoch(NEW.expires_at,'subsec')*1000 AS INTEGER),COALESCE(CAST(unixepoch(json_extract(NEW.evidence,'$.validUntil'),'subsec')*1000 AS INTEGER),CAST(unixepoch(NEW.expires_at,'subsec')*1000 AS INTEGER))));
END;
