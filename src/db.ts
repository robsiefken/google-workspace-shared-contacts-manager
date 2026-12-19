import type { ContactFields } from './contacts';
import type { AdminAccountRow, ContactRow, Database, GoogleSettingsRow, LoginAttemptRow } from './types';

const COLUMNS = `id, first_name, last_name, email, department, active,
  google_id, google_self_url, google_edit_url, google_synced_at, created_at, updated_at`;

// Rows that need a Google create, update or delete. Keep in step with syncStateOf().
const PENDING_WHERE = `(
  (active = 1 AND (google_id IS NULL OR google_synced_at IS NULL OR updated_at > google_synced_at))
  OR (active = 0 AND google_id IS NOT NULL)
)`;

export type ImportUpsertResult = 'inserted' | 'updated' | 'unchanged' | 'conflict';

export interface GoogleLink {
  googleId: string;
  selfUrl: string;
  editUrl: string;
}

export async function listContactRows(db: Database): Promise<ContactRow[]> {
  const result = await db
    .prepare(
      `SELECT ${COLUMNS} FROM contacts
       ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE, email COLLATE NOCASE`,
    )
    .all<ContactRow>();
  return result.results ?? [];
}

export async function listPendingContactRows(db: Database, afterId: number, limit: number): Promise<ContactRow[]> {
  const result = await db
    .prepare(
      `SELECT ${COLUMNS} FROM contacts
       WHERE id > ? AND ${PENDING_WHERE}
       ORDER BY id
       LIMIT ?`,
    )
    .bind(afterId, limit)
    .all<ContactRow>();
  return result.results ?? [];
}

export async function countPendingContactRows(db: Database, afterId: number): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS count FROM contacts WHERE id > ? AND ${PENDING_WHERE}`)
    .bind(afterId)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

/** Rows that are already synced or stay local only. Used for the first sync batch summary. */
export async function countSkippedContactRows(db: Database): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS count FROM contacts WHERE NOT (${PENDING_WHERE})`)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

export async function getContactRowById(db: Database, id: number): Promise<ContactRow | null> {
  return await db.prepare(`SELECT ${COLUMNS} FROM contacts WHERE id = ?`).bind(id).first<ContactRow>();
}

export async function getContactRowByEmail(db: Database, email: string): Promise<ContactRow | null> {
  return await db
    .prepare(`SELECT ${COLUMNS} FROM contacts WHERE email = ? COLLATE NOCASE`)
    .bind(email)
    .first<ContactRow>();
}

async function getContactRowByGoogleId(db: Database, googleId: string): Promise<ContactRow | null> {
  return await db
    .prepare(`SELECT ${COLUMNS} FROM contacts WHERE google_id = ?`)
    .bind(googleId)
    .first<ContactRow>();
}

export interface NewContactRow {
  fields: ContactFields;
  active: boolean;
  now: string;
}

/** Insert several new contacts in one statement. Callers keep the batch small. */
export async function insertContactRows(db: Database, rows: NewContactRow[]): Promise<void> {
  if (rows.length === 0) return;
  const placeholders = rows.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
  const values = rows.flatMap(({ fields, active, now }) => [
    fields.first_name,
    fields.last_name,
    fields.email,
    fields.department,
    active ? 1 : 0,
    now,
    now,
  ]);
  await db
    .prepare(
      `INSERT INTO contacts
        (first_name, last_name, email, department, active, created_at, updated_at)
       VALUES ${placeholders}`,
    )
    .bind(...values)
    .run();
}

export async function insertContactRow(
  db: Database,
  fields: ContactFields,
  active: boolean,
  now: string,
): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO contacts
        (first_name, last_name, email, department, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(fields.first_name, fields.last_name, fields.email, fields.department, active ? 1 : 0, now, now)
    .run();
  if (!result.success || result.meta.last_row_id === undefined) {
    throw new Error('The contact could not be saved.');
  }
  return Number(result.meta.last_row_id);
}

export async function updateContactRow(
  db: Database,
  id: number,
  fields: ContactFields,
  active: boolean,
  now: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE contacts
       SET first_name = ?, last_name = ?, email = ?, department = ?, active = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(fields.first_name, fields.last_name, fields.email, fields.department, active ? 1 : 0, now, id)
    .run();
}

export async function updateContactStatusRow(
  db: Database,
  id: number,
  active: boolean,
  now: string,
): Promise<void> {
  await db.prepare(`UPDATE contacts SET active = ?, updated_at = ? WHERE id = ?`).bind(active ? 1 : 0, now, id).run();
}

/** Delete a local record only when it has no Google link. Returns true when a row was deleted. */
export async function deleteUnlinkedContactRow(db: Database, id: number): Promise<boolean> {
  const result = await db.prepare(`DELETE FROM contacts WHERE id = ? AND google_id IS NULL`).bind(id).run();
  return result.success && Number(result.meta.changes ?? 0) > 0;
}

export async function setContactGoogleLink(
  db: Database,
  id: number,
  link: GoogleLink,
  syncedAt: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE contacts
       SET google_id = ?, google_self_url = ?, google_edit_url = ?, google_synced_at = ?
       WHERE id = ?`,
    )
    .bind(link.googleId, link.selfUrl, link.editUrl, syncedAt, id)
    .run();
}

export async function clearContactGoogleLink(db: Database, id: number, syncedAt: string): Promise<void> {
  await db
    .prepare(
      `UPDATE contacts
       SET google_id = NULL, google_self_url = NULL, google_edit_url = NULL, google_synced_at = ?
       WHERE id = ?`,
    )
    .bind(syncedAt, id)
    .run();
}

export interface ImportedContact {
  fields: ContactFields;
  googleId: string;
  selfUrl: string;
  editUrl: string;
}

/**
 * Apply one Google contact to SQLite and mark it active.
 * Matches by Google id first (so an email change in Google keeps the same row), then by email.
 */
export async function upsertImportedContact(
  db: Database,
  imported: ImportedContact,
  now: string,
): Promise<ImportUpsertResult> {
  const byGoogleId = await getContactRowByGoogleId(db, imported.googleId);
  const byEmail = await getContactRowByEmail(db, imported.fields.email);

  if (byGoogleId && byEmail && byGoogleId.id !== byEmail.id) return 'conflict';

  const existing = byGoogleId ?? byEmail;
  const fields = imported.fields;

  if (!existing) {
    await db
      .prepare(
        `INSERT INTO contacts
          (first_name, last_name, email, department, active,
           google_id, google_self_url, google_edit_url, google_synced_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        fields.first_name,
        fields.last_name,
        fields.email,
        fields.department,
        imported.googleId,
        imported.selfUrl,
        imported.editUrl,
        now,
        now,
        now,
      )
      .run();
    return 'inserted';
  }

  const unchanged =
    existing.first_name === fields.first_name &&
    existing.last_name === fields.last_name &&
    existing.email === fields.email &&
    existing.department === fields.department &&
    existing.active === 1 &&
    existing.google_id === imported.googleId &&
    existing.google_self_url === imported.selfUrl &&
    existing.google_edit_url === imported.editUrl &&
    existing.google_synced_at !== null &&
    existing.google_synced_at >= existing.updated_at;

  if (unchanged) return 'unchanged';

  await db
    .prepare(
      `UPDATE contacts
       SET first_name = ?, last_name = ?, email = ?, department = ?, active = 1,
           google_id = ?, google_self_url = ?, google_edit_url = ?, google_synced_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      fields.first_name,
      fields.last_name,
      fields.email,
      fields.department,
      imported.googleId,
      imported.selfUrl,
      imported.editUrl,
      now,
      now,
      existing.id,
    )
    .run();
  return 'updated';
}

export async function insertSessionRow(
  db: Database,
  tokenHash: string,
  expiresAt: number,
  now: string,
): Promise<void> {
  await db
    .prepare(`INSERT INTO sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)`)
    .bind(tokenHash, expiresAt, now)
    .run();
}

export async function getSessionExpiry(db: Database, tokenHash: string): Promise<number | null> {
  const row = await db
    .prepare(`SELECT expires_at FROM sessions WHERE token_hash = ?`)
    .bind(tokenHash)
    .first<{ expires_at: number }>();
  return row ? Number(row.expires_at) : null;
}

export async function deleteSessionRow(db: Database, tokenHash: string): Promise<void> {
  await db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run();
}

export async function deleteExpiredSessions(db: Database, nowMs: number): Promise<void> {
  await db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).bind(nowMs).run();
}

export async function deleteAllSessionsRow(db: Database): Promise<void> {
  await db.prepare('DELETE FROM sessions').run();
}

export const SCHEDULED_RUN_HISTORY_LIMIT = 5;

export interface ScheduledSyncRow {
  enabled: number;
  last_run_at: string | null;
  last_status: string | null;
  last_message: string | null;
  running_until: number;
  sync_cursor: number;
}

export interface ScheduledSyncRunRow {
  run_at: string;
  status: string;
  message: string;
}

export async function listScheduledSyncRuns(db: Database): Promise<ScheduledSyncRunRow[]> {
  const result = await db
    .prepare(`SELECT run_at, status, message FROM scheduled_sync_runs ORDER BY id DESC LIMIT ?`)
    .bind(SCHEDULED_RUN_HISTORY_LIMIT)
    .all<ScheduledSyncRunRow>();
  return result.results ?? [];
}

export async function getScheduledSyncRow(db: Database): Promise<ScheduledSyncRow> {
  const row = await db
    .prepare(`SELECT enabled, last_run_at, last_status, last_message, running_until, sync_cursor FROM scheduled_sync WHERE id = 1`)
    .first<ScheduledSyncRow>();
  if (!row) throw new Error('Scheduled sync settings are missing. Apply the database migrations.');
  return row;
}

export async function setScheduledSyncEnabledRow(db: Database, enabled: boolean): Promise<void> {
  await db.prepare(`UPDATE scheduled_sync SET enabled = ? WHERE id = 1`).bind(enabled ? 1 : 0).run();
}

export async function recordScheduledSyncRunRow(
  db: Database,
  runAt: string,
  status: string,
  message: string,
): Promise<void> {
  // One batch keeps the history list and the latest-run fields in step.
  await db.batch([
    db.prepare(`INSERT INTO scheduled_sync_runs (run_at, status, message) VALUES (?, ?, ?)`).bind(runAt, status, message),
    db
      .prepare(`DELETE FROM scheduled_sync_runs WHERE id NOT IN (SELECT id FROM scheduled_sync_runs ORDER BY id DESC LIMIT ?)`)
      .bind(SCHEDULED_RUN_HISTORY_LIMIT),
    db
      .prepare(`UPDATE scheduled_sync SET last_run_at = ?, last_status = ?, last_message = ? WHERE id = 1`)
      .bind(runAt, status, message),
  ]);
}

export async function setScheduledSyncCursorRow(db: Database, cursor: number): Promise<void> {
  await db.prepare(`UPDATE scheduled_sync SET sync_cursor = ? WHERE id = 1`).bind(cursor).run();
}

/** Take the shared Google operation lease. Returns false when another sync or import holds it. */
export async function acquireGoogleOperationLock(
  db: Database,
  nowMs: number,
  leaseMs: number,
  ownerToken: string,
): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE scheduled_sync SET running_until = ?, running_token = ? WHERE id = 1 AND running_until <= ?`)
    .bind(nowMs + leaseMs, ownerToken, nowMs)
    .run();
  return result.success && Number(result.meta.changes ?? 0) > 0;
}

/** Release the lease only if this caller still holds it. */
export async function releaseGoogleOperationLock(db: Database, ownerToken: string): Promise<void> {
  await db
    .prepare(`UPDATE scheduled_sync SET running_until = 0, running_token = '' WHERE id = 1 AND running_token = ?`)
    .bind(ownerToken)
    .run();
}

export async function getGoogleSettingsRow(db: Database): Promise<GoogleSettingsRow | null> {
  return await db
    .prepare('SELECT domain, client_id, client_secret, refresh_token, updated_at FROM google_settings WHERE id = 1')
    .first<GoogleSettingsRow>();
}

export async function saveGoogleSettingsRow(
  db: Database,
  settings: Omit<GoogleSettingsRow, 'allowed_emails' | 'updated_at'>,
  updatedAt: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT OR REPLACE INTO google_settings
        (id, domain, client_id, client_secret, refresh_token, updated_at)
       VALUES (1, ?, ?, ?, ?, ?)`,
    )
    .bind(
      settings.domain,
      settings.client_id,
      settings.client_secret,
      settings.refresh_token,
      updatedAt,
    )
    .run();
}

export async function getAdminAccountRow(db: Database): Promise<AdminAccountRow | null> {
  return await db
    .prepare('SELECT id, username, password_hash, must_change_password, updated_at FROM admin_account WHERE id = 1')
    .first<AdminAccountRow>();
}

export async function setAdminPasswordRow(db: Database, passwordHash: string, updatedAt: string): Promise<void> {
  await db
    .prepare('UPDATE admin_account SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = 1')
    .bind(passwordHash, updatedAt)
    .run();
}

export async function getLoginAttemptRow(db: Database, clientKey: string): Promise<LoginAttemptRow | null> {
  return await db
    .prepare('SELECT client_key, failures, window_started_at, blocked_until FROM login_attempts WHERE client_key = ?')
    .bind(clientKey)
    .first<LoginAttemptRow>();
}

export async function saveLoginAttemptRow(db: Database, row: LoginAttemptRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO login_attempts (client_key, failures, window_started_at, blocked_until)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(client_key) DO UPDATE SET
         failures = excluded.failures,
         window_started_at = excluded.window_started_at,
         blocked_until = excluded.blocked_until`,
    )
    .bind(row.client_key, row.failures, row.window_started_at, row.blocked_until)
    .run();
}

export async function deleteLoginAttemptRow(db: Database, clientKey: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempts WHERE client_key = ?').bind(clientKey).run();
}

export function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}
