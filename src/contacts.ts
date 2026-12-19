import type { ContactDto, ContactRow, SyncState } from './types';

export interface ContactFields {
  first_name: string;
  last_name: string;
  email: string;
  department: string;
}

export type FieldErrors = Partial<Record<keyof ContactFields, string>>;

const MAX_NAME = 100;
const MAX_DEPARTMENT = 100;
const MAX_EMAIL = 254;

// Local part @ one or more domain labels. The domain needs at least one dot.
const EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function cleanText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function cleanEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidEmail(value: string): boolean {
  if (value.length === 0 || value.length > MAX_EMAIL) return false;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at > 64) return false;
  return EMAIL_RE.test(value);
}

export function displayName(contact: Pick<ContactFields, 'first_name' | 'last_name'>): string {
  return [contact.first_name, contact.last_name].filter(Boolean).join(' ');
}

function readText(
  raw: Record<string, unknown>,
  key: string,
  label: string,
  errors: FieldErrors,
  maxLength: number,
): string {
  const value = raw[key];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    errors[key as keyof ContactFields] = `${label} must be text.`;
    return '';
  }
  const clean = cleanText(value);
  if (clean.length > maxLength) {
    errors[key as keyof ContactFields] = `${label} must be ${maxLength} characters or fewer.`;
  }
  return clean;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

/** Validate the four editable contact fields. Email is stored lower-case. */
export function validateContactFields(raw: unknown): ValidationResult<ContactFields> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: { email: 'Send a JSON object with contact fields.' } };
  }
  const obj = raw as Record<string, unknown>;
  const errors: FieldErrors = {};

  const first_name = readText(obj, 'first_name', 'First name', errors, MAX_NAME);
  const last_name = readText(obj, 'last_name', 'Last name', errors, MAX_NAME);
  const department = readText(obj, 'department', 'Department', errors, MAX_DEPARTMENT);

  if (first_name.length === 0 && last_name.length === 0) {
    errors.first_name = 'Enter a first name or a last name.';
  }

  let email = '';
  if (obj.email === undefined || obj.email === null || typeof obj.email !== 'string') {
    errors.email = 'Enter an email address.';
  } else {
    email = cleanEmail(obj.email);
    if (!isValidEmail(email)) {
      errors.email = 'Enter a valid email address, such as name@example.com.';
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { first_name, last_name, email, department } };
}

export function fieldsEqual(a: ContactFields, b: ContactFields): boolean {
  return (
    a.first_name === b.first_name &&
    a.last_name === b.last_name &&
    a.email === b.email &&
    a.department === b.department
  );
}

export function syncStateOf(row: ContactRow): SyncState {
  if (row.active === 1) {
    if (!row.google_id) return 'pending_create';
    if (!row.google_synced_at || row.updated_at > row.google_synced_at) return 'pending_update';
    return 'synced';
  }
  return row.google_id ? 'pending_delete' : 'none';
}

export function needsSync(row: ContactRow): boolean {
  const state = syncStateOf(row);
  return state === 'pending_create' || state === 'pending_update' || state === 'pending_delete';
}

export function toContactDto(row: ContactRow): ContactDto {
  return {
    id: row.id,
    first_name: row.first_name,
    last_name: row.last_name,
    email: row.email,
    department: row.department,
    active: row.active === 1,
    google_id: row.google_id,
    google_synced_at: row.google_synced_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    sync_state: syncStateOf(row),
  };
}

export function fieldsFromRow(row: ContactRow): ContactFields {
  return {
    first_name: row.first_name,
    last_name: row.last_name,
    email: row.email,
    department: row.department,
  };
}
