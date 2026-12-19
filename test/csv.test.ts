import { describe, expect, it } from 'vitest';
import { CsvError, contactsToCsv, parseContactsCsv, parseCsv } from '../src/csv';
import type { ContactDto } from '../src/types';

function contact(overrides: Partial<ContactDto> = {}): ContactDto {
  return {
    id: 1,
    first_name: 'Ada',
    last_name: 'Lovelace',
    email: 'ada@example.com',
    department: 'Research',
    active: true,
    google_id: null,
    google_synced_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    sync_state: 'pending_create',
    ...overrides,
  };
}

describe('parseCsv', () => {
  it('reads quoted commas, doubled quotes, newlines, a BOM and skips blank lines', () => {
    const csv = '\uFEFFfirst_name,last_name,email,department,active\r\n' +
      '"Ada, A.",Lovelace,ada@example.com,"Research ""Lab""",true\r\n' +
      '\r\n' +
      '"Multi\nLine",Name,multi@example.com,,false\r\n';
    expect(parseCsv(csv)).toEqual([
      ['first_name', 'last_name', 'email', 'department', 'active'],
      ['Ada, A.', 'Lovelace', 'ada@example.com', 'Research "Lab"', 'true'],
      ['Multi\nLine', 'Name', 'multi@example.com', '', 'false'],
    ]);
  });

  it('handles a final record without a newline and trailing empty cells', () => {
    expect(parseCsv('a,b,\r\nc,d')).toEqual([['a', 'b', ''], ['c', 'd']]);
  });

  it('rejects a broken quoted value', () => {
    expect(() => parseCsv('a,"b')).toThrow(CsvError);
    expect(() => parseCsv('"a"x,b')).toThrow(CsvError);
  });
});

describe('parseContactsCsv', () => {
  it('maps friendly headers, cleans values and parses status', () => {
    const parsed = parseContactsCsv(
      'E-mail,First Name,Last Name,Dept,Status\n' +
      '"Ada@Example.com"," Ada ","Lovelace","Research, Lab",yes\n' +
      'bob@example.com,Bob,Stone,,inactive\n' +
      'carol@example.com,Carol,King,Ops,\n',
    );
    expect(parsed.total_rows).toBe(3);
    expect(parsed.skipped_rows).toEqual([]);
    expect(parsed.rows).toEqual([
      {
        row: 2,
        fields: { first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com', department: 'Research, Lab' },
        active: true,
      },
      {
        row: 3,
        fields: { first_name: 'Bob', last_name: 'Stone', email: 'bob@example.com', department: '' },
        active: false,
      },
      {
        row: 4,
        fields: { first_name: 'Carol', last_name: 'King', email: 'carol@example.com', department: 'Ops' },
        active: true,
      },
    ]);
  });

  it('skips invalid rows, bad status values and repeated CSV emails', () => {
    const parsed = parseContactsCsv(
      'first_name,last_name,email,department,active\n' +
      ',,missing@example.com,Ops,active\n' +
      'Bad,Email,not-an-email,,active\n' +
      'Active,Bad,badactive@example.com,,maybe\n' +
      'First,One,dup@example.com,,active\n' +
      'Second,Two,DUP@example.com,,inactive\n',
    );
    expect(parsed.total_rows).toBe(5);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({ row: 5, active: true, fields: { email: 'dup@example.com' } });
    expect(parsed.skipped_rows).toEqual([
      { row: 2, email: 'missing@example.com', reason: 'Enter a first name or a last name.' },
      { row: 3, email: 'not-an-email', reason: 'Enter a valid email address, such as name@example.com.' },
      { row: 4, email: 'badactive@example.com', reason: 'Status must be active or inactive.' },
      { row: 6, email: 'dup@example.com', reason: 'This email appears more than once in the CSV file.' },
    ]);
  });

  it('accepts an export with only a header as an empty backup', () => {
    expect(parseContactsCsv('first_name,last_name,email,department,active\r\n')).toEqual({
      total_rows: 0,
      rows: [],
      skipped_rows: [],
    });
  });

  it('reports header problems', () => {
    expect(() => parseContactsCsv('')).toThrow('The CSV file is empty.');
    expect(() => parseContactsCsv('first_name,last_name,department\nAda,Lovelace,Research')).toThrow('needs an email column');
    expect(() => parseContactsCsv('email,department\nada@example.com,Research')).toThrow('needs a first_name or last_name column');
    expect(() => parseContactsCsv('email,email\nada@example.com,other@example.com')).toThrow('more than one email column');
  });
});

describe('contactsToCsv', () => {
  it('writes the backup header and escapes commas and quotes', () => {
    const csv = contactsToCsv([
      contact({ first_name: 'Ada, "A."', last_name: 'Lovelace', email: 'ada@example.com', department: 'Research', active: true }),
      contact({ id: 2, first_name: 'Bob', last_name: 'Stone', email: 'bob@example.com', department: '', active: false }),
    ]);
    expect(csv).toBe(
      'first_name,last_name,email,department,active\r\n' +
      '"Ada, ""A.""",Lovelace,ada@example.com,Research,true\r\n' +
      'Bob,Stone,bob@example.com,,false\r\n',
    );
  });

  it('can be read back by parseContactsCsv', () => {
    const original = [
      contact({ first_name: 'Ada, "A."', last_name: 'Lovelace', department: 'Research, Lab', active: true }),
      contact({ id: 2, first_name: 'Bob', last_name: 'Stone', email: 'bob@example.com', department: '', active: false }),
    ];
    const parsed = parseContactsCsv(contactsToCsv(original));
    expect(parsed.rows.map(({ fields, active }) => ({ fields, active }))).toEqual(
      original.map(({ first_name, last_name, email, department, active }) => ({
        fields: { first_name, last_name, email, department },
        active,
      })),
    );
  });
});
