-- Scheduled sync switch, last run record, and a lease so Google operations do not overlap.
CREATE TABLE scheduled_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  last_status TEXT,
  last_message TEXT,
  running_until INTEGER NOT NULL DEFAULT 0
);

INSERT INTO scheduled_sync (id, enabled, running_until) VALUES (1, 0, 0);
