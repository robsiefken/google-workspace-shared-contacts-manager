-- Contacts stored in D1. "active = 1" means the contact should exist in Google.
-- Google link columns are filled after a successful create/update and cleared after a delete.
CREATE TABLE contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  department TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  google_id TEXT,
  google_self_url TEXT,
  google_edit_url TEXT,
  google_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_contacts_active ON contacts (active);

CREATE UNIQUE INDEX idx_contacts_google_id
  ON contacts (google_id)
  WHERE google_id IS NOT NULL;

-- Admin sessions. Only a SHA-256 hash of the cookie token is stored.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_sessions_expires_at ON sessions (expires_at);
