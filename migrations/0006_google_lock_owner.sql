-- Owner token for the Google operation lease. Only the holder can release it.
ALTER TABLE scheduled_sync ADD COLUMN running_token TEXT NOT NULL DEFAULT '';
