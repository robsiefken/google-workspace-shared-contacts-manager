import { describe, expect, it } from 'vitest';
import {
  cleanEmail,
  cleanText,
  fieldsEqual,
  fieldsFromRow,
  isValidEmail,
  needsSync,
  syncStateOf,
  toContactDto,
  validateContactFields,
} from '../src/contacts';
import type { ContactRow } from '../src/types';

function row(overrides: Partial<ContactRow> = {}): ContactRow {
  return {
    id: 1,
    first_name: 'Maya',
    last_name: 'Chen',
    email: 'maya@partner.example',
    department: 'Partnerships',
    active: 1,
    google_id: null,
    google_self_url: null,
    google_edit_url: null,
    google_synced_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('contact field validation', () => {
  it('normalises whitespace and lower-cases the email', () => {
    const result = validateContactFields({
      first_name: '  Maya   Anne ',
      last_name: ' Chen ',
      email: '  Maya.Chen@Partner.Example ',
      department: '  Strategic   Partnerships ',
    });
    expect(result).toEqual({
      ok: true,
      value: {
        first_name: 'Maya Anne',
        last_name: 'Chen',
        email: 'maya.chen@partner.example',
        department: 'Strategic Partnerships',
      },
    });
  });

  it('allows a single-name contact and treats department as optional', () => {
    expect(validateContactFields({ first_name: 'Fitzgerald', last_name: '', email: 'fitz@legacy.example' })).toEqual({
      ok: true,
      value: { first_name: 'Fitzgerald', last_name: '', email: 'fitz@legacy.example', department: '' },
    });
    expect(validateContactFields({ first_name: '', last_name: 'Chen', email: 'chen@partner.example' })).toMatchObject({
      ok: true,
      value: { first_name: '', last_name: 'Chen' },
    });
  });

  it('requires at least one name and a valid email', () => {
    const result = validateContactFields({ first_name: '  ', last_name: '', email: 'not-an-email', department: '' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.first_name).toContain('first name or a last name');
      expect(result.errors.email).toContain('valid email');
    }
  });

  it('rejects wrong field types and non-object payloads', () => {
    expect(validateContactFields(null).ok).toBe(false);
    expect(validateContactFields([]).ok).toBe(false);
    expect(validateContactFields('Maya').ok).toBe(false);
    const wrongType = validateContactFields({ first_name: 42, last_name: 'Chen', email: 'maya@partner.example' });
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) expect(wrongType.errors.first_name).toBe('First name must be text.');
  });

  it('enforces maximum lengths', () => {
    const result = validateContactFields({
      first_name: 'a'.repeat(101),
      last_name: 'b'.repeat(101),
      email: `${'c'.repeat(65)}@example.com`,
      department: 'd'.repeat(101),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.first_name).toContain('100 characters');
      expect(result.errors.last_name).toContain('100 characters');
      expect(result.errors.department).toContain('100 characters');
      expect(result.errors.email).toBeTruthy();
    }
  });

  it('checks email shape', () => {
    expect(isValidEmail('maya@partner.example')).toBe(true);
    expect(isValidEmail('maya.chen+alerts@sub.partner.example')).toBe(true);
    expect(isValidEmail('maya@localhost')).toBe(false);
    expect(isValidEmail('maya@@partner.example')).toBe(false);
    expect(isValidEmail('maya chen@partner.example')).toBe(false);
    expect(isValidEmail('')).toBe(false);
  });

  it('has small cleanup helpers', () => {
    expect(cleanText('  a \n b  ')).toBe('a b');
    expect(cleanEmail(' Maya@Example.COM ')).toBe('maya@example.com');
  });
});

describe('sync state', () => {
  it('marks a new active local contact as pending create', () => {
    const target = row();
    expect(syncStateOf(target)).toBe('pending_create');
    expect(needsSync(target)).toBe(true);
  });

  it('marks a linked active contact as synced only after its last edit', () => {
    const synced = row({
      google_id: 'google-1',
      google_synced_at: '2026-01-01T00:00:05.000Z',
      updated_at: '2026-01-01T00:00:05.000Z',
    });
    expect(syncStateOf(synced)).toBe('synced');
    expect(needsSync(synced)).toBe(false);

    const edited = { ...synced, updated_at: '2026-01-01T00:00:06.000Z' };
    expect(syncStateOf(edited)).toBe('pending_update');
    expect(needsSync(edited)).toBe(true);
  });

  it('marks linked inactive contacts for removal and unlinked inactive contacts as local only', () => {
    const linked = row({ active: 0, google_id: 'google-1' });
    expect(syncStateOf(linked)).toBe('pending_delete');
    expect(needsSync(linked)).toBe(true);

    const local = row({ active: 0, google_id: null });
    expect(syncStateOf(local)).toBe('none');
    expect(needsSync(local)).toBe(false);
  });

  it('treats a linked active contact without a sync timestamp as pending update', () => {
    expect(syncStateOf(row({ google_id: 'google-1', google_synced_at: null }))).toBe('pending_update');
  });
});

describe('contact DTO helpers', () => {
  it('converts active integers to booleans and adds sync state', () => {
    const dto = toContactDto(row({ active: 0 }));
    expect(dto.active).toBe(false);
    expect(dto.sync_state).toBe('none');
    expect(dto).not.toHaveProperty('google_edit_url');
    expect(dto).not.toHaveProperty('google_self_url');
  });

  it('compares only editable fields', () => {
    const base = { first_name: 'Maya', last_name: 'Chen', email: 'maya@partner.example', department: 'Partnerships' };
    expect(fieldsEqual(base, { ...base })).toBe(true);
    expect(fieldsEqual(base, { ...base, department: 'Finance' })).toBe(false);
    expect(fieldsFromRow(row())).toEqual(base);
  });
});
