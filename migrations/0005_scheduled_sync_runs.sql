-- Recent scheduled sync runs, newest first by id. The app keeps the latest 5.
CREATE TABLE scheduled_sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at TEXT NOT NULL,
  status TEXT NOT NULL,
  message TEXT NOT NULL
);

-- Keep the latest run that was saved before this migration.
INSERT INTO scheduled_sync_runs (run_at, status, message)
SELECT last_run_at, last_status, COALESCE(last_message, '')
FROM scheduled_sync
WHERE id = 1 AND last_run_at IS NOT NULL AND last_status IS NOT NULL;
