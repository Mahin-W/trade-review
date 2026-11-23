CREATE TABLE research_runs (
 owner TEXT NOT NULL CHECK(owner='owner'), run_key TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('STARTED','COMPLETED','FAILED')),
 outcome TEXT CHECK(outcome IN ('report_created','no_material_change','market_closed','failed')),
 report_id TEXT, started_at INTEGER NOT NULL, finished_at INTEGER,
 PRIMARY KEY(owner,run_key),
 CHECK((status='STARTED' AND outcome IS NULL AND finished_at IS NULL) OR
       (status!='STARTED' AND outcome IS NOT NULL AND finished_at>=started_at)),
 CHECK((outcome='report_created' AND report_id IS NOT NULL) OR (outcome IS NOT 'report_created' AND report_id IS NULL))
);
CREATE TRIGGER research_runs_terminal BEFORE UPDATE ON research_runs
WHEN OLD.status!='STARTED' OR NEW.owner!=OLD.owner OR NEW.run_key!=OLD.run_key OR NEW.started_at!=OLD.started_at
BEGIN SELECT RAISE(ABORT,'Research run receipt is immutable'); END;
CREATE TABLE health_observations (
 component TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', ok INTEGER NOT NULL CHECK(ok IN(0,1)),
 code TEXT NOT NULL, last_attempt INTEGER NOT NULL, last_success INTEGER, failures INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(component,subject)
);
CREATE TABLE health_incidents (
 id TEXT PRIMARY KEY, component TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', code TEXT NOT NULL,
 first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, resolved_at INTEGER,
 generation INTEGER NOT NULL DEFAULT 1, notified_generation INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
 lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
 accepted INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
 UNIQUE(component,subject)
);
CREATE TABLE health_push_attempts (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, subject TEXT NOT NULL, attempted_at INTEGER NOT NULL,
 accepted INTEGER NOT NULL, failed INTEGER NOT NULL, removed INTEGER NOT NULL, code TEXT NOT NULL
);
CREATE INDEX health_push_attempts_time ON health_push_attempts(attempted_at DESC);
CREATE TABLE health_calendar (
 trading_date TEXT PRIMARY KEY, session TEXT NOT NULL CHECK(json_valid(session)), checked_at INTEGER NOT NULL
);
CREATE TABLE health_monitoring (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), started_at INTEGER NOT NULL
);
