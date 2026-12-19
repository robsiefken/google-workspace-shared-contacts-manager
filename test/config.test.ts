import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { ROOT, parsePort, parseVarsFile, resolveDatabasePath } from '../src/config';

describe('local config', () => {
  it('parses comments, quotes, blank lines, and values with equals signs', () => {
    const text = [
      '# comment',
      '',
      'GOOGLE_DOMAIN = example.com ',
      'GOOGLE_CLIENT_ID="client id"',
      "GOOGLE_CLIENT_SECRET='secret=with=equals'",
      'PLAIN=a=b=c',
      'NO_EQUALS',
      '=missing-key',
      'EMPTY=',
    ].join('\r\n');

    expect(parseVarsFile(text)).toEqual({
      GOOGLE_DOMAIN: 'example.com',
      GOOGLE_CLIENT_ID: 'client id',
      GOOGLE_CLIENT_SECRET: 'secret=with=equals',
      PLAIN: 'a=b=c',
      EMPTY: '',
    });
  });

  it('resolves the database path against the project root', () => {
    expect(resolveDatabasePath({})).toBe(join(ROOT, 'data', 'contacts.sqlite'));
    expect(resolveDatabasePath({ DATABASE_PATH: 'tmp/test.sqlite' })).toBe(join(ROOT, 'tmp', 'test.sqlite'));
    const absolute = resolve(tmpdir(), 'contacts-absolute.sqlite');
    expect(resolveDatabasePath({ DATABASE_PATH: absolute })).toBe(absolute);
  });

  it('parses valid ports and rejects invalid values', () => {
    expect(parsePort(undefined)).toBe(8787);
    expect(parsePort('')).toBe(8787);
    expect(parsePort('  ')).toBe(8787);
    expect(parsePort('8787')).toBe(8787);
    expect(parsePort(' 65535 ')).toBe(65535);
    for (const value of ['0', '-1', '1.5', '65536', 'abc', '80x']) {
      expect(() => parsePort(value)).toThrow(/APP_PORT must be a whole number from 1 to 65535/);
    }
  });
});
