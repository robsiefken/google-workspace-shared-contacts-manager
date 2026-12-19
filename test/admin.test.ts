import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hashPassword, normalizeUsername, validateNewPassword, verifyPassword } from '../src/admin';

const MIGRATION_DEFAULT_HASH =
  'pbkdf2-sha256$100000$4f1faddcfbff290e890e51bb057f8e3c$2b4754cb0cae3b4cf84ef81bd0b5ffd46bbfe059732b2f3816707db31d687586';

describe('local admin password hashing', () => {
  it('accepts the default migration password hash', async () => {
    const migration = readFileSync('migrations/0008_admin_account.sql', 'utf8');
    expect(migration).toContain(MIGRATION_DEFAULT_HASH);
    expect(await verifyPassword('password', MIGRATION_DEFAULT_HASH)).toBe(true);
    expect(await verifyPassword('wrong', MIGRATION_DEFAULT_HASH)).toBe(false);
  });

  it('creates unique salted hashes and verifies them', async () => {
    const first = await hashPassword('new-password-1');
    const second = await hashPassword('new-password-1');
    expect(first).not.toBe(second);
    expect(first).toMatch(/^pbkdf2-sha256\$100000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(await verifyPassword('new-password-1', first)).toBe(true);
    expect(await verifyPassword('new-password-2', first)).toBe(false);
    expect(await verifyPassword('new-password-1', 'not-a-hash')).toBe(false);
  });
});

describe('local admin validation', () => {
  it('normalizes user names', () => {
    expect(normalizeUsername('  Admin ')).toBe('admin');
    expect(normalizeUsername(undefined)).toBe('');
  });

  it('rejects short, default and user-name passwords', () => {
    expect(validateNewPassword('', 'admin')).toContain('Enter');
    expect(validateNewPassword('short', 'admin')).toContain('at least 8');
    expect(validateNewPassword('password', 'admin')).toContain('default password');
    expect(validateNewPassword('admin', 'admin')).not.toBeNull();
    expect(validateNewPassword(' Admin ', 'admin')).not.toBeNull();
    expect(validateNewPassword('a'.repeat(129), 'admin')).toContain('128');
    expect(validateNewPassword('new-password-1', 'admin')).toBeNull();
  });
});
