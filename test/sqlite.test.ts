import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDatabase, migrateDatabase, openLocalDatabase } from '../src/sqlite';

const PROJECT_MIGRATIONS = fileURLToPath(new URL('../migrations/', import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'contacts-sqlite-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeMigrationsDir(files: Record<string, string>): string {
  const dir = makeTempDir();
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

function memoryDatabase(): LocalDatabase {
  return new LocalDatabase(new DatabaseSync(':memory:'));
}

async function columnValues(db: LocalDatabase, sql: string, column = 'name'): Promise<string[]> {
  const rows = await db.prepare(sql).all<Record<string, string>>();
  return rows.results.map((row) => row[column]);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('LocalDatabase adapter', () => {
  it('binds values to a new statement without changing the original', async () => {
    const db = memoryDatabase();
    await db.prepare('CREATE TABLE items (name TEXT NOT NULL)').run();
    const insert = db.prepare('INSERT INTO items (name) VALUES (?)');

    await insert.bind('first').run();
    await insert.bind('second').run();

    const rows = await db.prepare('SELECT name FROM items ORDER BY name').all<{ name: string }>();
    expect(rows.results.map((row) => row.name)).toEqual(['first', 'second']);
    await expect(insert.run()).rejects.toThrow();
  });

  it('returns a full row, one column, or null from first', async () => {
    const db = memoryDatabase();
    await db.prepare('CREATE TABLE items (name TEXT, note TEXT)').run();
    await db.prepare('INSERT INTO items (name, note) VALUES (?, ?)').bind('alpha', undefined).run();

    expect(await db.prepare('SELECT name, note FROM items').first()).toEqual({ name: 'alpha', note: null });
    expect(await db.prepare('SELECT name FROM items').first<string>('name')).toBe('alpha');
    expect(await db.prepare('SELECT note FROM items').first<string>('note')).toBeNull();
    expect(await db.prepare('SELECT name FROM items WHERE name = ?').bind('missing').first()).toBeNull();
  });

  it('returns all rows and an empty result list', async () => {
    const db = memoryDatabase();
    await db.prepare('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)').run();
    await db.prepare('INSERT INTO items (name) VALUES (?)').bind('a').run();
    await db.prepare('INSERT INTO items (name) VALUES (?)').bind('b').run();

    const rows = await db.prepare('SELECT id, name FROM items ORDER BY id').all<{ id: number; name: string }>();
    expect(rows.results).toEqual([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ]);
    expect(await db.prepare('SELECT id FROM items WHERE id > ?').bind(99).all()).toEqual({ results: [] });
  });

  it('returns success, changed row count, and last row id from run', async () => {
    const db = memoryDatabase();
    await db.prepare('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)').run();

    const inserted = await db.prepare('INSERT INTO items (name) VALUES (?)').bind('a').run();
    expect(inserted).toEqual({ success: true, meta: { changes: 1, last_row_id: 1 } });

    await db.prepare('INSERT INTO items (name) VALUES (?)').bind('b').run();

    const updated = await db.prepare('UPDATE items SET name = ? WHERE id <= ?').bind('changed', 2).run();
    expect(updated).toEqual({ success: true, meta: { changes: 2, last_row_id: 2 } });

    const deleted = await db.prepare('DELETE FROM items WHERE id > ?').bind(50).run();
    expect(deleted.meta.changes).toBe(0);
  });

  it('runs batch statements in one transaction and returns each result', async () => {
    const db = memoryDatabase();
    await db.prepare('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)').run();
    const insert = db.prepare('INSERT INTO items (name) VALUES (?)');

    const results = (await db.batch([insert.bind('a'), insert.bind('b')])) as Array<{ meta: { last_row_id?: number } }>;
    expect(results.map((result) => result.meta.last_row_id)).toEqual([1, 2]);
    expect(await db.prepare('SELECT COUNT(*) AS count FROM items').first<number>('count')).toBe(2);
  });

  it('rolls back all batch statements when one fails', async () => {
    const db = memoryDatabase();
    await db.prepare('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)').run();
    await db.prepare('INSERT INTO items (id, name) VALUES (?, ?)').bind(1, 'existing').run();
    const insert = db.prepare('INSERT INTO items (id, name) VALUES (?, ?)');

    await expect(
      db.batch([
        db.prepare('INSERT INTO items (name) VALUES (?)').bind('rolled-back'),
        insert.bind(1, 'duplicate'),
      ]),
    ).rejects.toThrow();

    const rows = await db.prepare('SELECT id, name FROM items ORDER BY id').all<{ id: number; name: string }>();
    expect(rows.results).toEqual([{ id: 1, name: 'existing' }]);
  });

  it('opens a file database, creates its folder, and enables WAL and busy timeout', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'nested', 'contacts.sqlite');
    const db = openLocalDatabase(dbPath);
    try {
      expect(existsSync(dbPath)).toBe(true);
      expect(await db.prepare('PRAGMA journal_mode').first<Record<string, unknown>>()).toEqual({ journal_mode: 'wal' });
      const busy = await db.prepare('PRAGMA busy_timeout').first<Record<string, unknown>>();
      expect(Object.values(busy ?? {})[0]).toBe(5000);

      await db.prepare('CREATE TABLE notes (body TEXT)').run();
      await db.prepare('INSERT INTO notes (body) VALUES (?)').bind('hello').run();
      expect(await db.prepare('SELECT body FROM notes').first<string>('body')).toBe('hello');
    } finally {
      db.close();
    }
  });
});

describe('migrateDatabase', () => {
  it('applies SQL files in name order, ignores other files, and is idempotent', async () => {
    const dir = makeMigrationsDir({
      '0010_insert.sql': "INSERT INTO items (name, note) VALUES ('ten', 'ok');",
      '0001_create.sql': 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
      '0002_alter.sql': 'ALTER TABLE items ADD COLUMN note TEXT;',
      'README.md': 'Not a migration.',
      'helper.sql': 'CREATE TABLE should_not_exist (id INTEGER);',
      'notes.txt': 'ignore me',
      '0003_backup.sql.bak': 'CREATE TABLE also_ignored (id INTEGER);',
    });
    const db = memoryDatabase();

    expect(migrateDatabase(db, dir)).toEqual(['0001_create.sql', '0002_alter.sql', '0010_insert.sql']);
    expect(await db.prepare('SELECT name, note FROM items').first()).toEqual({ name: 'ten', note: 'ok' });
    expect(await columnValues(db, 'SELECT name FROM _migrations ORDER BY name')).toEqual(['0001_create.sql', '0002_alter.sql', '0010_insert.sql']);
    expect(
      await columnValues(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('should_not_exist', 'also_ignored')"),
    ).toEqual([]);
    expect(migrateDatabase(db, dir)).toEqual([]);

    writeFileSync(join(dir, '0020_extra.sql'), 'CREATE TABLE extra (id INTEGER);');
    expect(migrateDatabase(db, dir)).toEqual(['0020_extra.sql']);
    expect(await db.prepare('SELECT name, note FROM items').first()).toEqual({ name: 'ten', note: 'ok' });
  });

  it('rolls back a failed migration, records nothing, and keeps earlier migrations', async () => {
    const dir = makeMigrationsDir({
      '0001_ok.sql': 'CREATE TABLE kept (id INTEGER PRIMARY KEY);',
      '0002_bad.sql': 'CREATE TABLE partial (id INTEGER); INSERT INTO missing_table (id) VALUES (1);',
      '0003_after.sql': 'CREATE TABLE after_bad (id INTEGER);',
    });
    const db = memoryDatabase();

    expect(() => migrateDatabase(db, dir)).toThrow(/Migration 0002_bad\.sql failed:/);
    expect(await columnValues(db, 'SELECT name FROM _migrations ORDER BY name')).toEqual(['0001_ok.sql']);
    expect(await columnValues(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).toEqual([
      '_migrations',
      'kept',
    ]);
  });

  it('applies all project migrations from a clean database and then has nothing pending', async () => {
    const db = memoryDatabase();
    const applied = migrateDatabase(db, PROJECT_MIGRATIONS);
    expect(applied).toEqual([...applied].sort());
    expect(migrateDatabase(db, PROJECT_MIGRATIONS)).toEqual([]);
    expect(await columnValues(db, "SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual(
      expect.arrayContaining(['contacts', 'sessions', 'scheduled_sync', 'scheduled_sync_runs', 'google_settings']),
    );
    expect(await columnValues(db, 'SELECT name FROM _migrations')).toHaveLength(applied.length);
  });
});
