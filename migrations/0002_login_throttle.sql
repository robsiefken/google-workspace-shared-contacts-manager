-- Failed sign-in counters for the local admin account. Old rows are removed during login.
CREATE TABLE login_attempts (
  client_key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  window_started_at INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL
);

CREATE INDEX idx_login_attempts_cleanup ON login_attempts (blocked_until, window_started_at);
