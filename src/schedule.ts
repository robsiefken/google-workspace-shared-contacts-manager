import {
  acquireGoogleOperationLock,
  getScheduledSyncRow,
  listScheduledSyncRuns,
  recordScheduledSyncRunRow,
  releaseGoogleOperationLock,
  setScheduledSyncCursorRow,
  type ScheduledSyncRow,
  type ScheduledSyncRunRow,
} from './db';
import { syncContacts, type GoogleGateway, type SyncSummary } from './sync';
import type { Database } from './types';

/** Long enough for one large sync run, short enough to recover after a crash. */
export const GOOGLE_OPERATION_LOCK_MS = 10 * 60 * 1000;
const MAX_MESSAGE_LENGTH = 300;

export type ScheduledRunStatus = 'success' | 'issues' | 'error';

export interface ScheduledSyncRun {
  run_at: string;
  status: ScheduledRunStatus;
  message: string;
}

export interface ScheduledSyncState {
  enabled: boolean;
  last_run_at: string | null;
  last_status: ScheduledRunStatus | null;
  last_message: string | null;
  runs: ScheduledSyncRun[];
}

export interface ScheduledSyncResult {
  ran: boolean;
  reason?: 'disabled' | 'busy';
  status?: ScheduledRunStatus;
  message?: string;
}

export interface GoogleAccess {
  google: GoogleGateway | null;
  problem: string | null;
}

function shortMessage(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH - 3)}...` : text;
}

function scheduledStatus(value: string | null): ScheduledRunStatus | null {
  return value === 'success' || value === 'issues' || value === 'error' ? value : null;
}

export function toScheduledSyncState(
  row: ScheduledSyncRow,
  runs: ScheduledSyncRunRow[] = [],
): ScheduledSyncState {
  const history: ScheduledSyncRun[] = [];
  for (const run of runs) {
    const status = scheduledStatus(run.status);
    if (!status) continue;
    history.push({ run_at: run.run_at, status, message: typeof run.message === 'string' ? run.message : '' });
  }
  return {
    enabled: row.enabled === 1,
    last_run_at: row.last_run_at,
    last_status: scheduledStatus(row.last_status),
    last_message: row.last_message,
    runs: history,
  };
}

/** Read the switch plus the latest stored scheduled runs, newest first. */
export async function getScheduledSyncState(db: Database): Promise<ScheduledSyncState> {
  const row = await getScheduledSyncRow(db);
  const runs = await listScheduledSyncRuns(db);
  return toScheduledSyncState(row, runs);
}

export function describeSyncSummary(summary: SyncSummary, remaining = 0): string {
  const changed = summary.created + summary.updated + summary.deleted;
  const parts: string[] = [];
  if (summary.created > 0) parts.push(`${summary.created} added`);
  if (summary.updated > 0) parts.push(`${summary.updated} updated`);
  if (summary.deleted > 0) parts.push(`${summary.deleted} deleted`);

  const sent = changed > 0
    ? `${changed === 1 ? '1 change' : `${changed} changes`} sent to Google (${parts.join(', ')}).`
    : 'No Google changes were sent.';
  const more = remaining > 0
    ? ` ${remaining === 1 ? '1 contact remains' : `${remaining} contacts remain`} pending for the next run.`
    : '';
  if (summary.failed === 0) {
    return changed > 0 || remaining > 0 ? `${sent}${more}` : 'No pending changes.';
  }

  const failed = summary.failed === 1
    ? '1 contact failed and stays pending.'
    : `${summary.failed} contacts failed and stay pending.`;
  return `${sent} ${failed}${more}`;
}

/**
 * Run one scheduled sync if the switch is on and no other Google operation holds the lock.
 * The result is saved on the schedule row and in the recent-runs table.
 */
export async function runScheduledSync(
  db: Database,
  getGoogle: () => GoogleAccess,
  now: () => string = () => new Date().toISOString(),
  nowMs: () => number = () => Date.now(),
): Promise<ScheduledSyncResult> {
  const row = await getScheduledSyncRow(db);
  if (row.enabled !== 1) return { ran: false, reason: 'disabled' };

  const lockToken = crypto.randomUUID();
  if (!(await acquireGoogleOperationLock(db, nowMs(), GOOGLE_OPERATION_LOCK_MS, lockToken))) {
    return { ran: false, reason: 'busy' };
  }

  const startedAt = now();
  try {
    // Check the switch again after taking the lock so turning it off wins the race.
    const lockedRow = await getScheduledSyncRow(db);
    if (lockedRow.enabled !== 1) return { ran: false, reason: 'disabled' };

    try {
      const { google, problem } = getGoogle();
      if (!google) {
        const message = shortMessage(problem || 'Google credentials are not set.');
        await recordScheduledSyncRunRow(db, startedAt, 'error', message);
        return { ran: true, status: 'error', message };
      }

      const startCursor = Number.isSafeInteger(lockedRow.sync_cursor) && lockedRow.sync_cursor > 0 ? lockedRow.sync_cursor : 0;
      const summary = await syncContacts(db, google, { afterId: startCursor });
      const nextCursor = summary.has_more && summary.next_after_id !== null ? summary.next_after_id : 0;
      const status: ScheduledRunStatus = summary.failed > 0 ? 'issues' : 'success';
      const message = shortMessage(describeSyncSummary(summary, summary.has_more ? summary.remaining : 0));
      await setScheduledSyncCursorRow(db, nextCursor);
      await recordScheduledSyncRunRow(db, startedAt, status, message);
      return { ran: true, status, message };
    } catch (error) {
      const message = shortMessage(error instanceof Error ? error.message : String(error));
      await recordScheduledSyncRunRow(db, startedAt, 'error', message);
      return { ran: true, status: 'error', message };
    }
  } finally {
    await releaseGoogleOperationLock(db, lockToken);
  }
}
