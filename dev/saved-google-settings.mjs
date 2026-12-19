// Temporarily clears the local saved Google settings row so checks run against the mock config.
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DB_PATH = resolve(process.env.DATABASE_PATH || 'data/contacts.sqlite');
const COLUMNS = 'domain, client_id, client_secret, refresh_token, allowed_emails, updated_at';

function openDb() {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

export function takeSavedGoogleSettings() {
  try {
    const db = openDb();
    try {
      const row = db.prepare(`SELECT ${COLUMNS} FROM google_settings WHERE id = 1`).get() ?? null;
      if (row) db.prepare('DELETE FROM google_settings WHERE id = 1').run();
      return row;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function clearSavedGoogleSettings() {
  const db = openDb();
  try {
    db.prepare('DELETE FROM google_settings WHERE id = 1').run();
  } finally {
    db.close();
  }
}

export function restoreSavedGoogleSettings(row) {
  if (!row) return;
  try {
    const db = openDb();
    try {
      db.prepare(`INSERT OR REPLACE INTO google_settings (id, ${COLUMNS}) VALUES (1, ?, ?, ?, ?, ?, ?)`).run(
        row.domain,
        row.client_id,
        row.client_secret,
        row.refresh_token,
        row.allowed_emails,
        row.updated_at,
      );
    } finally {
      db.close();
    }
  } catch {
    // Leave the test state alone if the local database cannot be restored.
  }
}
