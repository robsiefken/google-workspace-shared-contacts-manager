import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Database, DatabaseStatement } from './types';

class SqliteStatement implements DatabaseStatement {
  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): DatabaseStatement {
    return new SqliteStatement(this.sqlite, this.sql, values);
  }

  private inputs(): SQLInputValue[] {
    return this.params.map((value) => (value === undefined ? null : value)) as SQLInputValue[];
  }

  async first<T>(column?: string): Promise<T | null> {
    const row = this.sqlite.prepare(this.sql).get(...this.inputs()) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (column !== undefined) return (row[column] ?? null) as T;
    return row as T;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.sqlite.prepare(this.sql).all(...this.inputs()) as T[] };
  }

  async run(): Promise<{ success: boolean; meta: { changes?: number; last_row_id?: number } }> {
    const result = this.sqlite.prepare(this.sql).run(...this.inputs());
    return {
      success: true,
      meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
    };
  }
}

export class LocalDatabase implements Database {
  constructor(readonly sqlite: DatabaseSync) {}

  prepare(sql: string): DatabaseStatement {
    return new SqliteStatement(this.sqlite, sql);
  }

  async batch(statements: DatabaseStatement[]): Promise<unknown[]> {
    this.sqlite.exec('BEGIN');
    try {
      const results: unknown[] = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      rollbackQuietly(this.sqlite);
      throw error;
    }
  }

  close(): void {
    this.sqlite.close();
  }
}

function rollbackQuietly(sqlite: DatabaseSync): void {
  try {
    sqlite.exec('ROLLBACK');
  } catch {
    // Keep the original error if SQLite already ended the transaction.
  }
}

export function openLocalDatabase(dbPath: string): LocalDatabase {
  mkdirSync(dirname(dbPath), { recursive: true });
  const sqlite = new DatabaseSync(dbPath);
  try {
    sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  } catch (error) {
    sqlite.close();
    throw error;
  }
  return new LocalDatabase(sqlite);
}

/** Apply pending .sql files from the migrations folder in file name order. */
export function migrateDatabase(db: LocalDatabase, migrationsDir: string): string[] {
  db.sqlite.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const done = new Set(
    (db.sqlite.prepare('SELECT name FROM _migrations').all() as Array<{ name: string }>).map((row) => row.name),
  );
  const files = readdirSync(migrationsDir)
    .filter((name) => /^\d+.*\.sql$/.test(name))
    .sort();
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    db.sqlite.exec('BEGIN');
    try {
      db.sqlite.exec(sql);
      db.sqlite.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
      db.sqlite.exec('COMMIT');
    } catch (error) {
      rollbackQuietly(db.sqlite);
      throw new Error(`Migration ${file} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    applied.push(file);
  }
  return applied;
}
