-- OAuth settings saved from the app. Empty fields fall back to .dev.vars.
CREATE TABLE google_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  domain TEXT NOT NULL DEFAULT '',
  client_id TEXT NOT NULL DEFAULT '',
  client_secret TEXT NOT NULL DEFAULT '',
  refresh_token TEXT NOT NULL DEFAULT '',
  allowed_emails TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
