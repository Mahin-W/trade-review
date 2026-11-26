-- An optional reviewed take-profit turns a position's protective stop into a
-- one-cancels-other exit pair at the broker: the same stop, plus a limit above
-- the entry, with Alpaca cancelling whichever leg does not fill.
--
-- The column is nullable on purpose. Every existing child keeps a bare stop and
-- the proven single-order path; only a card whose owner approved a take-profit
-- takes the OCO path at all. If that path fails the position still has its
-- stop, because the stop is never the optional half.
ALTER TABLE trade_protective_orders ADD COLUMN take_profit_price TEXT;

-- Written once, with the claim, exactly like the stop price beside it. A later
-- edit could leave the journal describing an exit pair the broker is not
-- holding, which is the one thing this table exists to make impossible.
CREATE TRIGGER trade_protection_take_profit_immutable BEFORE UPDATE ON trade_protective_orders
WHEN NEW.take_profit_price IS NOT OLD.take_profit_price
BEGIN SELECT RAISE(ABORT,'Reviewed take-profit terms are immutable'); END;

-- A take-profit at or below the stop is not an exit pair, it is a guaranteed
-- immediate sale at the worse of the two prices.
CREATE TRIGGER trade_protection_take_profit_above_stop BEFORE INSERT ON trade_protective_orders
WHEN NEW.take_profit_price IS NOT NULL
 AND (CAST(NEW.take_profit_price AS REAL)<=CAST(NEW.stop_price AS REAL) OR CAST(NEW.take_profit_price AS REAL)<=0)
BEGIN SELECT RAISE(ABORT,'A reviewed take-profit must sit above its stop'); END;
