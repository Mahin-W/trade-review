-- 0022 stopped pushing recoveries, but a problem still pushed on every re-open,
-- and an intermittent fault re-opens constantly. requests/research-protocol
-- reached generation 628, roughly 314 cycles. The protection check reached 14
-- in eight days, three of them on the morning of 2026-11-26 -- a market
-- holiday, nothing trading, and both protective stops healthy at the broker the
-- whole time. The watchdog damps its own re-opens to once an hour, but
-- protection's writer bumps generation on every transition, so the damping has
-- to live here, at the notification layer, where it covers every writer.
--
-- The first time something breaks it still pushes immediately: that is the
-- alert worth having, and an incident row is created once per component and
-- subject. A missed research slot keeps its own subject per slot, so every
-- missed morning is a new incident and still alerts at once, inside its
-- 75-minute Run now window.
--
-- What changes is the RE-OPEN. A check that recovers and fails again must now
-- stay failed for three consecutive observations before it pushes again, the
-- same bar the backup monitor has always used. A fault that flaps never
-- reaches three, so it never pushes again; a fault that genuinely returns
-- does, and says so once.
--
-- Nothing is hidden. The health page and the status endpoint report the
-- component as failing from its first failed observation, and protectionReady
-- still blocks new buys immediately. Only the repeat push waits.

DROP TRIGGER notification_health_transition;
CREATE TRIGGER notification_health_transition AFTER UPDATE ON health_incidents WHEN NEW.generation!=OLD.generation
BEGIN
 -- Clearing the previous alert stays unconditional: an alert that is no longer
 -- true must stop showing, whether or not anything replaces it.
 UPDATE notification_events SET completed_at=NEW.last_seen WHERE kind='health' AND subject=NEW.id AND completed_at IS NULL;
END;

-- The re-open path. failures is reset to zero by any success, so three means
-- three in a row. The event id carries the incident's current generation, so
-- the alert a brand-new incident already pushed is deduplicated rather than
-- pushed twice.
CREATE TRIGGER notification_health_sustained AFTER UPDATE ON health_observations
WHEN NEW.ok=0 AND NEW.failures=3 AND OLD.failures<3
BEGIN
 -- Deduplicated by an explicit guard rather than OR IGNORE: SQLite lets the
 -- statement that fired a trigger override the trigger body's own conflict
 -- clause, and the writers here are upserts, so OR IGNORE would abort instead.
 INSERT INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at)
 SELECT 'health:'||i.id||':'||i.generation,'owner','health',i.id,
  json_object('healthAlertId',i.id,'healthState','problem','healthComponent',i.component),
  NEW.last_attempt,NEW.last_attempt+21600000
 FROM health_incidents i
 WHERE i.component=NEW.component AND i.subject=NEW.subject AND i.resolved_at IS NULL
   AND NOT EXISTS(SELECT 1 FROM notification_events e WHERE e.id='health:'||i.id||':'||i.generation);
END;
