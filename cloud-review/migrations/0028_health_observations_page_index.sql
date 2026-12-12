-- The health page orders by ok, last_attempt DESC, component, subject. The
-- existing health_observations_failure index is (ok,last_attempt) ASC, so the
-- mixed direction makes it unusable for that sort: SQLite scanned the table
-- and then sorted it, reading about 900 rows to return 470. This index matches
-- the ORDER BY exactly, which removes the sorter pass entirely.
CREATE INDEX IF NOT EXISTS health_observations_page
  ON health_observations(ok, last_attempt DESC, component, subject);
