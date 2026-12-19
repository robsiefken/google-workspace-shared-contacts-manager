import { cleanEmail, cleanText, validateContactFields, type ContactFields } from './contacts';
import { insertContactRow, insertContactRows, isUniqueConstraintError, listContactRows } from './db';
import type { ContactDto, Database } from './types';

export const MAX_CSV_BYTES = 1024 * 1024;
const CSV_INSERT_BATCH_SIZE = 10;
const MAX_SKIPPED_DETAILS = 50;

export class CsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvError';
  }
}

export interface CsvSkippedRow {
  row: number;
  email: string;
  reason: string;
}

export interface ParsedCsvContact {
  row: number;
  fields: ContactFields;
  active: boolean;
}

export interface ParsedCsvResult {
  total_rows: number;
  rows: ParsedCsvContact[];
  skipped_rows: CsvSkippedRow[];
}

export interface CsvImportSummary {
  total_rows: number;
  inserted: number;
  skipped: number;
  skipped_rows: CsvSkippedRow[];
}

type CsvColumn = 'first_name' | 'last_name' | 'email' | 'department' | 'active';

const HEADER_ALIASES: Record<string, CsvColumn> = {
  first_name: 'first_name',
  firstname: 'first_name',
  last_name: 'last_name',
  lastname: 'last_name',
  email: 'email',
  e_mail: 'email',
  department: 'department',
  dept: 'department',
  active: 'active',
  status: 'active',
};

const ACTIVE_VALUES = new Set(['true', 'yes', '1', 'active']);
const INACTIVE_VALUES = new Set(['false', 'no', '0', 'inactive']);

function normalizeHeader(value: string): string {
  return value.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/** Parse RFC 4180 CSV text into records. Blank lines are ignored. */
export function parseCsv(text: string): string[][] {
  const source = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let afterQuote = false;
  let index = 0;

  const finishRecord = (): void => {
    record.push(field);
    field = '';
    afterQuote = false;
    if (!record.every((cell) => cell.trim() === '')) records.push(record);
    record = [];
  };

  while (index < source.length) {
    const ch = source[index];

    if (inQuotes) {
      if (ch === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        afterQuote = true;
        index += 1;
        continue;
      }
      field += ch;
      index += 1;
      continue;
    }

    if (afterQuote) {
      if (ch === ',') {
        record.push(field);
        field = '';
        afterQuote = false;
        index += 1;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        finishRecord();
        index += ch === '\r' && source[index + 1] === '\n' ? 2 : 1;
        continue;
      }
      if (ch === ' ' || ch === '\t') {
        index += 1;
        continue;
      }
      throw new CsvError('The CSV file has text after a closing quote.');
    }

    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
        index += 1;
        continue;
      }
      // Be lenient with a quote inside an unquoted value, such as O"Brien.
      field += ch;
      index += 1;
      continue;
    }
    if (ch === ',') {
      record.push(field);
      field = '';
      index += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      finishRecord();
      index += ch === '\r' && source[index + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += ch;
    index += 1;
  }

  if (inQuotes) throw new CsvError('The CSV file has an unclosed quoted value.');
  if (afterQuote || field.length > 0 || record.length > 0) finishRecord();
  return records;
}

function escapeCsvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Build a CSV backup of the local contact fields. */
export function contactsToCsv(contacts: ContactDto[]): string {
  const lines = ['first_name,last_name,email,department,active'];
  for (const contact of contacts) {
    lines.push(
      [contact.first_name, contact.last_name, contact.email, contact.department, contact.active ? 'true' : 'false']
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Validate CSV rows without touching the database. Existing emails are checked in importContactsCsv.
 * The header is case-insensitive; names like "first name", "E-mail" and "status" are accepted.
 */
export function parseContactsCsv(text: string): ParsedCsvResult {
  const records = parseCsv(text);
  if (records.length === 0) throw new CsvError('The CSV file is empty.');

  const columns: Partial<Record<CsvColumn, number>> = {};
  for (let index = 0; index < records[0].length; index += 1) {
    const key = HEADER_ALIASES[normalizeHeader(records[0][index])];
    if (!key) continue;
    if (columns[key] !== undefined) throw new CsvError(`The CSV header has more than one ${key} column.`);
    columns[key] = index;
  }
  if (columns.email === undefined) {
    throw new CsvError('The CSV header needs an email column. Use commas between fields.');
  }
  if (columns.first_name === undefined && columns.last_name === undefined) {
    throw new CsvError('The CSV header needs a first_name or last_name column.');
  }

  const dataRecords = records.slice(1);
  const rows: ParsedCsvContact[] = [];
  const skippedRows: CsvSkippedRow[] = [];
  const seenEmails = new Set<string>();

  const skip = (row: number, email: string, reason: string): void => {
    skippedRows.push({ row, email: email || '(no email)', reason });
  };

  for (let index = 0; index < dataRecords.length; index += 1) {
    const record = dataRecords[index];
    const row = index + 2;
    const cell = (key: CsvColumn): string => {
      const columnIndex = columns[key];
      return columnIndex === undefined ? '' : record[columnIndex] ?? '';
    };

    const rawEmail = cleanEmail(cell('email'));
    const validated = validateContactFields({
      first_name: cleanText(cell('first_name')),
      last_name: cleanText(cell('last_name')),
      email: rawEmail,
      department: cleanText(cell('department')),
    });
    if (!validated.ok) {
      skip(row, rawEmail, Object.values(validated.errors)[0] ?? 'Check the row fields.');
      continue;
    }

    const email = validated.value.email;
    if (seenEmails.has(email)) {
      skip(row, email, 'This email appears more than once in the CSV file.');
      continue;
    }

    const activeText = cleanText(cell('active')).toLowerCase();
    let active = true;
    if (activeText) {
      if (ACTIVE_VALUES.has(activeText)) active = true;
      else if (INACTIVE_VALUES.has(activeText)) active = false;
      else {
        skip(row, email, 'Status must be active or inactive.');
        continue;
      }
    }

    seenEmails.add(email);
    rows.push({ row, fields: validated.value, active });
  }

  return { total_rows: dataRecords.length, rows, skipped_rows: skippedRows };
}

/**
 * Add CSV contacts to SQLite. Existing contacts are never changed.
 * Rows with an email already stored are skipped, as are invalid or repeated rows.
 */
export async function importContactsCsv(
  db: Database,
  text: string,
  now: () => string = () => new Date().toISOString(),
): Promise<CsvImportSummary> {
  const parsed = parseContactsCsv(text);
  const existingRows = await listContactRows(db);
  const existingEmails = new Set(existingRows.map((row) => row.email.toLowerCase()));

  const summary: CsvImportSummary = {
    total_rows: parsed.total_rows,
    inserted: 0,
    skipped: 0,
    skipped_rows: [],
  };
  const addSkip = (row: number, email: string, reason: string): void => {
    summary.skipped += 1;
    if (summary.skipped_rows.length < MAX_SKIPPED_DETAILS) {
      summary.skipped_rows.push({ row, email: email || '(no email)', reason });
    }
  };

  for (const skipped of parsed.skipped_rows) addSkip(skipped.row, skipped.email, skipped.reason);

  const pending: ParsedCsvContact[] = [];
  for (const contact of parsed.rows) {
    if (existingEmails.has(contact.fields.email)) {
      addSkip(contact.row, contact.fields.email, 'This email already exists.');
      continue;
    }
    pending.push(contact);
  }

  const timestamp = now();
  for (let start = 0; start < pending.length; start += CSV_INSERT_BATCH_SIZE) {
    const batch = pending.slice(start, start + CSV_INSERT_BATCH_SIZE);
    try {
      await insertContactRows(
        db,
        batch.map((item) => ({ fields: item.fields, active: item.active, now: timestamp })),
      );
      summary.inserted += batch.length;
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      // A concurrent write may have added one of these emails. Fall back to row inserts.
      for (const item of batch) {
        try {
          await insertContactRow(db, item.fields, item.active, timestamp);
          summary.inserted += 1;
        } catch (rowError) {
          if (isUniqueConstraintError(rowError)) {
            addSkip(item.row, item.fields.email, 'This email already exists.');
          } else {
            throw rowError;
          }
        }
      }
    }
  }

  return summary;
}
