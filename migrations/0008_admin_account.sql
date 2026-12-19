-- Single local admin account. The default sign-in is admin / password and must be changed on first use.
CREATE TABLE admin_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 1 CHECK (must_change_password IN (0, 1)),
  updated_at TEXT NOT NULL
);

INSERT INTO admin_account (id, username, password_hash, must_change_password, updated_at)
VALUES (
  1,
  'admin',
  'pbkdf2-sha256$100000$4f1faddcfbff290e890e51bb057f8e3c$2b4754cb0cae3b4cf84ef81bd0b5ffd46bbfe059732b2f3816707db31d687586',
  1,
  '2026-12-19T00:00:00.000Z'
);
