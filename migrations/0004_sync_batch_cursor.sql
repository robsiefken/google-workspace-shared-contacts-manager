-- Saved position for batched scheduled sync. 0 starts a new pass over pending contacts.
ALTER TABLE scheduled_sync ADD COLUMN sync_cursor INTEGER NOT NULL DEFAULT 0;
