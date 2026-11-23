-- A flapping check was notifying on every transition. Each fail/recover cycle
-- bumped generation twice, and each bump pushed: one incident reached
-- generation 419, meaning roughly 210 cycles and hundreds of alerts for a
-- single intermittent fault. Recoveries are no longer pushed at all -- the
-- owner asked not to be told when something fixes itself, and the app already
-- hides self-recovered checks -- so only a problem raises an alert.
DROP TRIGGER notification_health_transition;
CREATE TRIGGER notification_health_transition AFTER UPDATE ON health_incidents WHEN NEW.generation!=OLD.generation
BEGIN
 UPDATE notification_events SET completed_at=NEW.last_seen WHERE kind='health' AND subject=NEW.id AND completed_at IS NULL;
 INSERT OR IGNORE INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 SELECT 'health:'||NEW.id||':'||NEW.generation,'owner','health',NEW.id,json_object('healthAlertId',NEW.id,'healthState','problem','healthComponent',NEW.component),NEW.last_seen,NEW.last_seen+21600000
 WHERE NEW.resolved_at IS NULL;
END;
