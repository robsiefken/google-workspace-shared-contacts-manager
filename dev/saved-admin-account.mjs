// Backup, reset and restore the local admin account row for repeatable dev checks.
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DB_PATH = resolve(process.env.DATABASE_PATH || 'data/contacts.sqlite');
const COLUMNS = 'username, password_hash, must_change_password, updated_at';
const DEFAULT_ROW = {
  username: 'admin',
  password_hash:
    'pbkdf2-sha256$100000$4f1faddcfbff290e890e51bb057f8e3c$2b4754cb0cae3b4cf84ef81bd0b5ffd46bbfe059732b2f3816707db31d687586',
  must_change_password: 1,
  updated_at: '2026-12-19T00:00:00.000Z',
};

function openDb() {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

function writeRow(db, row) {
  db.prepare(
    `INSERT OR REPLACE INTO admin_account (id, ${COLUMNS}) VALUES (1, ?, ?, ?, ?)`,
  ).run(row.username, row.password_hash, row.must_change_password, row.updated_at);
}

export function takeSavedAdminAccount() {
  const db = openDb();
  try {
    return db.prepare(`SELECT ${COLUMNS} FROM admin_account WHERE id = 1`).get() ?? null;
  } finally {
    db.close();
  }
}

export function resetAdminAccountToDefault() {
  const db = openDb();
  try {
    writeRow(db, DEFAULT_ROW);
  } finally {
    db.close();
  }
}

export function clearLoginAttempts() {
  const db = openDb();
  try {
    db.prepare('DELETE FROM login_attempts WHERE client_key = ?').run('local-admin');
  } finally {
    db.close();
  }
}

export function restoreSavedAdminAccount(row) {
  try {
    const db = openDb();
    try {
      writeRow(db, row || DEFAULT_ROW);
    } finally {
      db.close();
    }
  } catch {
    // Leave the test state alone if the local database cannot be restored.
  }
}
