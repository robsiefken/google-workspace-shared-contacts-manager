import {
  cleanEmail,
  fieldsFromRow,
  isValidEmail,
  syncStateOf,
  validateContactFields,
  type ContactFields,
} from './contacts';
import {
  clearContactGoogleLink,
  countPendingContactRows,
  countSkippedContactRows,
  listPendingContactRows,
  setContactGoogleLink,
  upsertImportedContact,
  type GoogleLink,
} from './db';
import { GoogleApiError, type GoogleContact, type GoogleContactsClient } from './google';
import type { ContactRow, Database } from './types';

// Each request handles one small batch.
// One import batch reads one feed page plus a token request. One sync batch handles
// 10 pending contacts; an update with a 412 retry uses 4 Google requests, so the
// worst case is 1 + 10 * 4 = 41 external requests.
export const IMPORT_PAGE_LIMIT = 100;
export const SYNC_BATCH_LIMIT = 10;

export type GoogleGateway = Pick<
  GoogleContactsClient,
  'listContactsPage' | 'createContact' | 'updateContact' | 'deleteContact'
>;

export interface ImportSkip {
  email: string;
  reason: string;
}

export interface ImportSummary {
  total_from_google: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  skipped_contacts: ImportSkip[];
  has_more: boolean;
  next_page_url: string | null;
}

export interface ImportOptions {
  pageUrl?: string | null;
  pageLimit?: number;
}

export interface SyncFailure {
  id: number;
  email: string;
  action: 'create' | 'update' | 'delete';
  message: string;
}

export interface SyncSummary {
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  failed: number;
  failures: SyncFailure[];
}

export interface SyncBatchSummary extends SyncSummary {
  processed: number;
  has_more: boolean;
  next_after_id: number | null;
  remaining: number;
}

export interface SyncOptions {
  afterId?: number;
  limit?: number;
}

function isNotFound(error: unknown): boolean {
  return error instanceof GoogleApiError && (error.status === 404 || error.status === 410);
}

function isAuthFailure(error: unknown): boolean {
  return error instanceof GoogleApiError && error.status === 401;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Fetch one page of Google shared contacts and upsert them into SQLite as active.
 * Existing rows are matched by Google id first, then by email. Their status becomes
 * active and their fields take the values from Google. The caller passes next_page_url
 * back to continue with the next page.
 */
export async function importContacts(
  db: Database,
  google: GoogleGateway,
  options: ImportOptions = {},
  now: () => string = () => new Date().toISOString(),
): Promise<ImportSummary> {
  const page = await google.listContactsPage(options.pageUrl ?? null, options.pageLimit ?? IMPORT_PAGE_LIMIT);
  const remote = page.contacts;
  const summary: ImportSummary = {
    total_from_google: remote.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    skipped_contacts: [],
    has_more: page.nextUrl !== null,
    next_page_url: page.nextUrl,
  };

  const seenGoogleIds = new Set<string>();
  const seenEmails = new Set<string>();

  const skip = (email: string, reason: string): void => {
    summary.skipped += 1;
    if (summary.skipped_contacts.length < 50) summary.skipped_contacts.push({ email: email || '(no email)', reason });
  };

  for (const contact of remote) {
    const email = cleanEmail(contact.email ?? '');
    if (!isValidEmail(email)) {
      skip(contact.email ?? '', 'No valid email address on this Google contact.');
      continue;
    }
    if (!contact.googleId || !contact.editUrl) {
      skip(email, 'Google did not return an id and edit link for this contact.');
      continue;
    }
    if (seenGoogleIds.has(contact.googleId) || seenEmails.has(email)) {
      skip(email, 'The same contact or email appears more than once in Google.');
      continue;
    }
    seenGoogleIds.add(contact.googleId);
    seenEmails.add(email);

    const validated = validateContactFields({
      first_name: contact.firstName ?? '',
      last_name: contact.lastName ?? '',
      email,
      department: contact.department ?? '',
    });
    if (!validated.ok) {
      skip(email, Object.values(validated.errors)[0] ?? 'The contact fields are not valid.');
      continue;
    }

    const result = await upsertImportedContact(
      db,
      {
        fields: validated.value,
        googleId: contact.googleId,
        selfUrl: contact.selfUrl || contact.editUrl,
        editUrl: contact.editUrl,
      },
      now(),
    );

    if (result === 'inserted') summary.inserted += 1;
    else if (result === 'updated') summary.updated += 1;
    else if (result === 'unchanged') summary.unchanged += 1;
    else skip(email, 'This email and Google contact already belong to two different local records.');
  }

  return summary;
}

async function updateWithConflictRetry(
  google: GoogleGateway,
  row: ContactRow,
  fields: ContactFields,
): Promise<GoogleContact> {
  const selfUrl = row.google_self_url ?? '';
  const editUrl = row.google_edit_url ?? '';
  try {
    return await google.updateContact(fields, selfUrl, editUrl);
  } catch (error) {
    // A concurrent edit between GET and PUT gets a fresh retry with the new version.
    if (error instanceof GoogleApiError && error.status === 412) {
      return await google.updateContact(fields, selfUrl, editUrl);
    }
    throw error;
  }
}

/**
 * Push one batch of pending local changes to Google, ordered by contact id:
 *  - active rows not in Google are created
 *  - active rows edited since the last sync are updated
 *  - inactive rows linked to Google are deleted
 *  - inactive rows never sent to Google are skipped
 * Pass has_more/next_after_id back as afterId to continue. Failed contacts stay pending
 * and are skipped by the cursor for the rest of this pass. A 401 stops the batch at once.
 */
export async function syncContacts(
  db: Database,
  google: GoogleGateway,
  options: SyncOptions = {},
  now: () => string = () => new Date().toISOString(),
): Promise<SyncBatchSummary> {
  const afterId = Number.isSafeInteger(options.afterId) && (options.afterId ?? 0) > 0 ? options.afterId! : 0;
  const requestedLimit = options.limit ?? SYNC_BATCH_LIMIT;
  const limit = Math.max(1, Math.min(Number.isSafeInteger(requestedLimit) ? requestedLimit : SYNC_BATCH_LIMIT, SYNC_BATCH_LIMIT));
  const rows = await listPendingContactRows(db, afterId, limit);
  const summary: SyncBatchSummary = {
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: afterId === 0 ? await countSkippedContactRows(db) : 0,
    failed: 0,
    failures: [],
    processed: 0,
    has_more: false,
    next_after_id: null,
    remaining: 0,
  };

  const fail = (row: ContactRow, action: SyncFailure['action'], error: unknown): void => {
    summary.failed += 1;
    if (summary.failures.length < 50) {
      summary.failures.push({ id: row.id, email: row.email, action, message: messageOf(error) });
    }
  };

  for (const row of rows) {
    summary.processed += 1;
    const state = syncStateOf(row);
    const fields = fieldsFromRow(row);

    if (row.active === 1) {
      if (state === 'synced') {
        // The pending query excludes synced rows; keep this guard for safety.
        continue;
      }

      if (state === 'pending_create') {
        try {
          // Use the start time so an edit made during the Google call stays pending.
          const startedAt = now();
          const created = await google.createContact(fields);
          const link: GoogleLink = {
            googleId: created.googleId,
            selfUrl: created.selfUrl || created.editUrl,
            editUrl: created.editUrl,
          };
          await setContactGoogleLink(db, row.id, link, startedAt);
          summary.created += 1;
        } catch (error) {
          if (isAuthFailure(error)) throw error;
          fail(row, 'create', error);
        }
        continue;
      }

      // pending_update
      try {
        const startedAt = now();
        const updated = await updateWithConflictRetry(google, row, fields);
        const link: GoogleLink = {
          googleId: updated.googleId,
          selfUrl: updated.selfUrl || updated.editUrl,
          editUrl: updated.editUrl,
        };
        await setContactGoogleLink(db, row.id, link, startedAt);
        summary.updated += 1;
      } catch (error) {
        if (isAuthFailure(error)) throw error;
        if (!isNotFound(error)) {
          fail(row, 'update', error);
          continue;
        }
        // The contact was removed in Google. Add it again so the active row exists there.
        try {
          const recreateStartedAt = now();
          const recreated = await google.createContact(fields);
          const link: GoogleLink = {
            googleId: recreated.googleId,
            selfUrl: recreated.selfUrl || recreated.editUrl,
            editUrl: recreated.editUrl,
          };
          await setContactGoogleLink(db, row.id, link, recreateStartedAt);
          summary.created += 1;
        } catch (recreateError) {
          if (isAuthFailure(recreateError)) throw recreateError;
          fail(row, 'update', recreateError);
        }
      }
      continue;
    }

    // Inactive row.
    if (!row.google_id) {
      // The pending query excludes inactive local rows; keep this guard for safety.
      continue;
    }

    try {
      const startedAt = now();
      try {
        await google.deleteContact(row.google_edit_url ?? '', row.google_self_url ?? '');
      } catch (error) {
        if (!isNotFound(error)) throw error;
        // Already missing in Google: treat as deleted and clear the stale link.
      }
      await clearContactGoogleLink(db, row.id, startedAt);
      summary.deleted += 1;
    } catch (error) {
      if (isAuthFailure(error)) throw error;
      fail(row, 'delete', error);
    }
  }

  const lastId = rows.length > 0 ? rows[rows.length - 1].id : afterId;
  const remaining = await countPendingContactRows(db, lastId);
  summary.remaining = remaining;
  summary.has_more = remaining > 0;
  summary.next_after_id = remaining > 0 ? lastId : null;
  return summary;
}
