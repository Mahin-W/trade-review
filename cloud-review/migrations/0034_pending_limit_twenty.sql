-- At most 20 live cards may await a decision (owner decision 2026-12-18; was
-- 10). Same atomic trigger as 0008, only the ceiling changes.
DROP TRIGGER live_pending_limit;
CREATE TRIGGER live_pending_limit BEFORE INSERT ON trade_intents
WHEN NEW.mode='live' AND NEW.state='PENDING'
 AND (SELECT COUNT(*) FROM trade_intents
      WHERE account_id=NEW.account_id AND mode=NEW.mode AND state='PENDING'
        AND expires_at>NEW.created_at)>=20
BEGIN SELECT RAISE(ABORT,'live_pending_limit'); END;
