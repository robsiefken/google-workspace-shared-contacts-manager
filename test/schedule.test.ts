import { describe, expect, it } from 'vitest';
import {
  describeSyncSummary,
  getScheduledSyncState,
  runScheduledSync,
  toScheduledSyncState,
  type GoogleAccess,
} from '../src/schedule';
import { acquireGoogleOperationLock, releaseGoogleOperationLock } from '../src/db';
import type { GoogleGateway, SyncSummary } from '../src/sync';
import type { Database } from '../src/types';

interface FakeScheduleRow {
  enabled: number;
  last_run_at: string | null;
  last_status: string | null;
  last_message: string | null;
  running_until: number;
  running_token: string;
  sync_cursor: number;
}

interface FakeRunRow {
  id: number;
  run_at: string;
  status: string;
  message: string;
}

/** Minimal database stand-in for the schedule row, run history and lock statements used by runScheduledSync. */
class FakeScheduleDb {
  row: FakeScheduleRow;
  runs: FakeRunRow[] = [];
  nextRunId = 1;
  statements: string[] = [];
  onAcquire: (() => void) | null = null;

  constructor(row: Partial<FakeScheduleRow> = {}) {
    this.row = {
      enabled: 0,
      last_run_at: null,
      last_status: null,
      last_message: null,
      running_until: 0,
      running_token: '',
      sync_cursor: 0,
      ...row,
    };
  }

  async batch(statements: Array<{ run(): Promise<unknown> }>): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }

  prepare(sql: string) {
    this.statements.push(sql);
    const db = this;
    let args: unknown[] = [];
    const statement = {
      bind(...values: unknown[]) {
        args = values;
        return statement;
      },
      async first<T>(): Promise<T | null> {
        if (sql.includes('FROM scheduled_sync_runs')) return null;
        if (sql.includes('FROM scheduled_sync')) return { ...db.row } as T;
        return null;
      },
      async all<T>() {
        if (sql.includes('FROM scheduled_sync_runs')) {
          const [limit] = args as [number];
          const results = [...db.runs]
            .reverse()
            .slice(0, limit)
            .map(({ id: _id, ...run }) => run);
          return { results: results as T[] };
        }
        return { results: [] as T[] };
      },
      async run() {
        if (sql.includes('INSERT INTO scheduled_sync_runs')) {
          const [runAt, status, message] = args as [string, string, string];
          db.runs.push({ id: db.nextRunId, run_at: runAt, status, message });
          db.nextRunId += 1;
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.includes('DELETE FROM scheduled_sync_runs')) {
          const [limit] = args as [number];
          db.runs = db.runs.slice(-Math.max(1, limit));
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.includes('SET running_until = ?')) {
          const [leaseUntil, token, now] = args as [number, string, number];
          if (db.row.running_until <= now) {
            db.row.running_until = leaseUntil;
            db.row.running_token = token;
            db.onAcquire?.();
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        }
        if (sql.includes('SET last_run_at = ?')) {
          const [lastRunAt, lastStatus, lastMessage] = args as [string, string, string];
          db.row.last_run_at = lastRunAt;
          db.row.last_status = lastStatus;
          db.row.last_message = lastMessage;
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.includes('SET running_until = 0')) {
          const [token] = args as [string];
          if (db.row.running_token === token) {
            db.row.running_until = 0;
            db.row.running_token = '';
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        }
        if (sql.includes('SET sync_cursor = ?')) {
          db.row.sync_cursor = Number(args[0]);
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      },
    };
    return statement;
  }
}

function summary(overrides: Partial<SyncSummary> = {}): SyncSummary {
  return { created: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, failures: [], ...overrides };
}

describe('scheduled sync state', () => {
  it('maps the database row to the API shape', () => {
    expect(toScheduledSyncState({
      enabled: 1,
      last_run_at: '2026-01-01T00:00:00.000Z',
      last_status: 'issues',
      last_message: '1 contact failed and stays pending.',
      running_until: 0,
      sync_cursor: 0,
    })).toEqual({
      enabled: true,
      last_run_at: '2026-01-01T00:00:00.000Z',
      last_status: 'issues',
      last_message: '1 contact failed and stays pending.',
      runs: [],
    });

    expect(toScheduledSyncState({
      enabled: 0,
      last_run_at: null,
      last_status: 'unexpected',
      last_message: null,
      running_until: 0,
      sync_cursor: 0,
    })).toEqual({ enabled: false, last_run_at: null, last_status: null, last_message: null, runs: [] });
  });

  it('maps recent runs newest first and skips unknown statuses', () => {
    const row: FakeScheduleRow = {
      enabled: 1,
      last_run_at: '2026-01-01T00:15:00.000Z',
      last_status: 'issues',
      last_message: '1 contact failed and stays pending.',
      running_until: 0,
      running_token: '',
      sync_cursor: 0,
    };
    expect(toScheduledSyncState(row, [
      { run_at: '2026-01-01T00:15:00.000Z', status: 'issues', message: '1 contact failed and stays pending.' },
      { run_at: '2026-01-01T00:00:00.000Z', status: 'success', message: 'No pending changes.' },
      { run_at: '2025-12-31T23:45:00.000Z', status: 'unexpected', message: 'Old row.' },
    ])).toEqual({
      enabled: true,
      last_run_at: '2026-01-01T00:15:00.000Z',
      last_status: 'issues',
      last_message: '1 contact failed and stays pending.',
      runs: [
        { run_at: '2026-01-01T00:15:00.000Z', status: 'issues', message: '1 contact failed and stays pending.' },
        { run_at: '2026-01-01T00:00:00.000Z', status: 'success', message: 'No pending changes.' },
      ],
    });
  });

  it('describes the result of a sync run', () => {
    expect(describeSyncSummary(summary())).toBe('No pending changes.');
    expect(describeSyncSummary(summary({ created: 1, updated: 1, deleted: 1, skipped: 3 })))
      .toBe('3 changes sent to Google (1 added, 1 updated, 1 deleted).');
    expect(describeSyncSummary(summary({ updated: 2, failed: 1 })))
      .toBe('2 changes sent to Google (2 updated). 1 contact failed and stays pending.');
    expect(describeSyncSummary(summary({ failed: 2 })))
      .toBe('No Google changes were sent. 2 contacts failed and stay pending.');
    expect(describeSyncSummary(summary({ created: 2 }), 5))
      .toBe('2 changes sent to Google (2 added). 5 contacts remain pending for the next run.');
    expect(describeSyncSummary(summary(), 1))
      .toBe('No Google changes were sent. 1 contact remains pending for the next run.');
    expect(describeSyncSummary(summary({ failed: 1 }), 2))
      .toBe('No Google changes were sent. 1 contact failed and stays pending. 2 contacts remain pending for the next run.');
  });
});

describe('google operation lock', () => {
  it('keeps a newer lease when an older owner releases it', async () => {
    const db = new FakeScheduleDb();
    const fake = db as unknown as Database;
    expect(await acquireGoogleOperationLock(fake, 1_000, 100, 'first')).toBe(true);
    expect(await acquireGoogleOperationLock(fake, 1_001, 100, 'second')).toBe(false);
    expect(await acquireGoogleOperationLock(fake, 1_100, 100, 'second')).toBe(true);
    await releaseGoogleOperationLock(fake, 'first');
    expect(db.row.running_until).toBe(1_200);
    expect(db.row.running_token).toBe('second');
    await releaseGoogleOperationLock(fake, 'second');
    expect(db.row.running_until).toBe(0);
    expect(db.row.running_token).toBe('');
  });
});

describe('runScheduledSync', () => {
  const nowMs = () => 1_000;
  const now = () => '2026-01-01T00:00:00.000Z';

  it('does nothing while scheduled sync is off', async () => {
    const db = new FakeScheduleDb({ enabled: 0 });
    let askedGoogle = false;
    const result = await runScheduledSync(
      db as unknown as Database,
      () => {
        askedGoogle = true;
        return { google: null, problem: null };
      },
      now,
      nowMs,
    );

    expect(result).toEqual({ ran: false, reason: 'disabled' });
    expect(askedGoogle).toBe(false);
    expect(db.statements.some((sql) => sql.includes('SET running_until'))).toBe(false);
  });

  it('does not run if scheduled sync is turned off before the lock is acquired', async () => {
    const db = new FakeScheduleDb({ enabled: 1 });
    db.onAcquire = () => {
      db.row.enabled = 0;
    };
    let askedGoogle = false;
    const result = await runScheduledSync(
      db as unknown as Database,
      () => {
        askedGoogle = true;
        return { google: null, problem: null };
      },
      now,
      nowMs,
    );

    expect(result).toEqual({ ran: false, reason: 'disabled' });
    expect(askedGoogle).toBe(false);
    expect(db.row.running_until).toBe(0);
    expect(db.row.running_token).toBe('');
    expect(db.runs).toHaveLength(0);
  });

  it('skips a run when another Google operation holds the lease', async () => {
    const db = new FakeScheduleDb({ enabled: 1, running_until: 5_000 });
    let askedGoogle = false;
    const result = await runScheduledSync(
      db as unknown as Database,
      () => {
        askedGoogle = true;
        return { google: null, problem: null };
      },
      now,
      nowMs,
    );

    expect(result).toEqual({ ran: false, reason: 'busy' });
    expect(askedGoogle).toBe(false);
    expect(db.row.running_until).toBe(5_000);
  });

  it('records a setup error and releases the lease when Google is not ready', async () => {
    const db = new FakeScheduleDb({ enabled: 1 });
    const result = await runScheduledSync(
      db as unknown as Database,
      () => ({ google: null, problem: 'GOOGLE_DOMAIN is missing.' }),
      now,
      nowMs,
    );

    expect(result).toEqual({ ran: true, status: 'error', message: 'GOOGLE_DOMAIN is missing.' });
    expect(db.row).toMatchObject({
      last_run_at: '2026-01-01T00:00:00.000Z',
      last_status: 'error',
      last_message: 'GOOGLE_DOMAIN is missing.',
      running_until: 0,
    });
    expect(db.runs).toEqual([
      { id: 1, run_at: '2026-01-01T00:00:00.000Z', status: 'error', message: 'GOOGLE_DOMAIN is missing.' },
    ]);
  });

  it('runs Sync when on and records a successful empty run', async () => {
    const db = new FakeScheduleDb({ enabled: 1 });
    const google = {} as GoogleGateway;
    const access = (): GoogleAccess => ({ google, problem: null });
    const result = await runScheduledSync(db as unknown as Database, access, now, nowMs);

    expect(result).toEqual({ ran: true, status: 'success', message: 'No pending changes.' });
    expect(db.row).toMatchObject({
      last_run_at: '2026-01-01T00:00:00.000Z',
      last_status: 'success',
      last_message: 'No pending changes.',
      running_until: 0,
      sync_cursor: 0,
    });
    expect(db.statements.some((sql) => sql.includes('SET sync_cursor = ?'))).toBe(true);
  });

  it('resets a saved sync cursor after an empty batch', async () => {
    const db = new FakeScheduleDb({ enabled: 1, sync_cursor: 42 });
    const result = await runScheduledSync(
      db as unknown as Database,
      () => ({ google: {} as GoogleGateway, problem: null }),
      now,
      nowMs,
    );

    expect(result).toEqual({ ran: true, status: 'success', message: 'No pending changes.' });
    expect(db.row.sync_cursor).toBe(0);
  });

  it('keeps only the five latest runs and returns them newest first', async () => {
    const db = new FakeScheduleDb({ enabled: 1 });
    for (let index = 1; index <= 5; index += 1) {
      db.runs.push({
        id: index,
        run_at: `2026-01-01T00:0${index}:00.000Z`,
        status: 'success',
        message: `Run ${index}`,
      });
    }
    db.nextRunId = 6;

    const result = await runScheduledSync(
      db as unknown as Database,
      () => ({ google: {} as GoogleGateway, problem: null }),
      now,
      nowMs,
    );
    expect(result).toEqual({ ran: true, status: 'success', message: 'No pending changes.' });
    expect(db.runs).toHaveLength(5);
    expect(db.runs.map((run) => run.id)).toEqual([2, 3, 4, 5, 6]);

    const state = await getScheduledSyncState(db as unknown as Database);
    expect(state.runs.map((run) => run.message)).toEqual([
      'No pending changes.',
      'Run 5',
      'Run 4',
      'Run 3',
      'Run 2',
    ]);
  });
});
