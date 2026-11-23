-- Scheduled slots retain their UTC research key; manual runs use a separate
-- namespace. Attempts are immutable terminal receipts, not new schedule slots.
ALTER TABLE research_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE research_runs ADD COLUMN scheduled_hour INTEGER;
ALTER TABLE research_runs ADD COLUMN slot_at INTEGER;
ALTER TABLE research_runs ADD COLUMN lease_token TEXT;
ALTER TABLE research_runs ADD COLUMN lease_expires_at INTEGER;
ALTER TABLE research_runs ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE research_runs ADD COLUMN coverage TEXT;
ALTER TABLE research_runs ADD COLUMN calendar_evidence TEXT;
ALTER TABLE research_runs ADD COLUMN failure_reason TEXT;
ALTER TABLE research_runs ADD COLUMN public_report_id TEXT;
ALTER TABLE research_runs ADD COLUMN private_started INTEGER NOT NULL DEFAULT 0;
ALTER TABLE research_runs ADD COLUMN market_evidence TEXT;
ALTER TABLE research_runs ADD COLUMN used_market INTEGER NOT NULL DEFAULT 0;
ALTER TABLE research_runs ADD COLUMN used_context INTEGER NOT NULL DEFAULT 0;
ALTER TABLE research_runs ADD COLUMN used_proposal INTEGER NOT NULL DEFAULT 0;
CREATE TABLE research_run_attempts (
 run_key TEXT NOT NULL,attempt_key TEXT NOT NULL,run_token TEXT NOT NULL UNIQUE,
 started_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('STARTED','COMPLETED','FAILED')),
 outcome TEXT,finished_at INTEGER,failure_reason TEXT,report_id TEXT,coverage TEXT,
 PRIMARY KEY(run_key,attempt_key)
);
CREATE TRIGGER research_attempt_terminal BEFORE UPDATE ON research_run_attempts
WHEN OLD.status!='STARTED' OR NEW.run_key!=OLD.run_key OR NEW.attempt_key!=OLD.attempt_key OR NEW.run_token!=OLD.run_token OR NEW.started_at!=OLD.started_at OR NEW.expires_at!=OLD.expires_at
BEGIN SELECT RAISE(ABORT,'Research attempt receipt is immutable'); END;
DROP TRIGGER research_runs_terminal;
CREATE TRIGGER research_runs_terminal BEFORE UPDATE ON research_runs
WHEN OLD.status='COMPLETED' OR NEW.owner!=OLD.owner OR NEW.run_key!=OLD.run_key OR NEW.started_at!=OLD.started_at
 OR (OLD.kind!='legacy' AND (NEW.kind!=OLD.kind OR NEW.scheduled_hour IS NOT OLD.scheduled_hour OR NEW.slot_at IS NOT OLD.slot_at))
 OR NEW.used_market<OLD.used_market OR NEW.used_context<OLD.used_context OR NEW.used_proposal<OLD.used_proposal
BEGIN SELECT RAISE(ABORT,'Completed research slots and consumed budgets are immutable'); END;
