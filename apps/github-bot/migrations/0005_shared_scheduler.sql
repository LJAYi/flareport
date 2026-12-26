-- One row per local Service Binding. A lease covers the 15-minute Cron lifetime.
CREATE TABLE IF NOT EXISTS scheduler_jobs (
  binding TEXT PRIMARY KEY,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  last_slot INTEGER NOT NULL DEFAULT -1,
  started_at INTEGER,
  finished_at INTEGER,
  status TEXT CHECK (status IN ('running', 'success', 'failure')),
  error_code TEXT,
  successes INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0
);
