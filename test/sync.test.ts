import { describe, expect, it } from 'vitest';
import { GoogleApiError } from '../src/google';
import { syncContacts, type GoogleGateway } from '../src/sync';
import type { ContactRow, Database } from '../src/types';

function row(id: number, overrides: Partial<ContactRow> = {}): ContactRow {
  return {
    id,
    first_name: 'Person',
    last_name: String(id),
    email: `person${id}@example.com`,
    department: '',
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

function isPending(contact: ContactRow): boolean {
  if (contact.active === 1) {
    return !contact.google_id || !contact.google_synced_at || contact.updated_at > contact.google_synced_at;
  }
  return Boolean(contact.google_id);
}

/** Small database stand-in for the contact queries used by syncContacts. */
class FakeSyncDb {
  rows: ContactRow[];
  statements: string[] = [];

  constructor(rows: ContactRow[]) {
    this.rows = rows;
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
      async all<T>() {
        if (sql.includes('WHERE id > ? AND') && sql.includes('ORDER BY id')) {
          const [afterId, limit] = args as [number, number];
          const results = db.rows
            .filter((contact) => contact.id > afterId && isPending(contact))
            .sort((a, b) => a.id - b.id)
            .slice(0, limit);
          return { results: results as T[] };
        }
        return { results: [] as T[] };
      },
      async first<T>(): Promise<T | null> {
        if (sql.includes('SELECT COUNT(*) AS count FROM contacts WHERE id > ? AND')) {
          const [afterId] = args as [number];
          const count = db.rows.filter((contact) => contact.id > afterId && isPending(contact)).length;
          return { count } as T;
        }
        if (sql.includes('SELECT COUNT(*) AS count FROM contacts WHERE NOT')) {
          const count = db.rows.filter((contact) => !isPending(contact)).length;
          return { count } as T;
        }
        return null;
      },
      async run() {
        if (sql.includes('SET google_id = ?, google_self_url = ?')) {
          const [googleId, selfUrl, editUrl, syncedAt, id] = args as [string, string, string, string, number];
          const target = db.rows.find((contact) => contact.id === id);
          if (target) {
            target.google_id = googleId;
            target.google_self_url = selfUrl;
            target.google_edit_url = editUrl;
            target.google_synced_at = syncedAt;
          }
          return { success: true, meta: { changes: target ? 1 : 0 } };
        }
        if (sql.includes('SET google_id = NULL')) {
          const [syncedAt, id] = args as [string, number];
          const target = db.rows.find((contact) => contact.id === id);
          if (target) {
            target.google_id = null;
            target.google_self_url = null;
            target.google_edit_url = null;
            target.google_synced_at = syncedAt;
          }
          return { success: true, meta: { changes: target ? 1 : 0 } };
        }
        return { success: true, meta: { changes: 0 } };
      },
    };
    return statement;
  }
}

function fakeGoogle(failEmails = new Set<string>()): { gateway: GoogleGateway; calls: string[] } {
  const calls: string[] = [];
  const gateway = {
    async createContact(fields: { email: string }) {
      calls.push(`create:${fields.email}`);
      if (failEmails.has(fields.email)) throw new GoogleApiError('Google request failed (500).', 500);
      return {
        googleId: `google-${fields.email}`,
        selfUrl: `https://www.google.com/contact/${fields.email}`,
        editUrl: `https://www.google.com/contact/${fields.email}/1`,
        firstName: '',
        lastName: '',
        email: fields.email,
        department: '',
      };
    },
    async updateContact() {
      throw new GoogleApiError('not used', 500);
    },
    async deleteContact() {
      throw new GoogleApiError('not used', 500);
    },
    async listContactsPage() {
      return { contacts: [], nextUrl: null };
    },
  } as unknown as GoogleGateway;
  return { gateway, calls };
}

const now = () => '2026-01-01T00:00:10.000Z';

describe('batched sync', () => {
  it('stops at the batch limit, returns a cursor, and finishes on the next call', async () => {
    const rows = Array.from({ length: 12 }, (_, index) => row(index + 1));
    rows.push(row(13, {
      google_id: 'google-synced',
      google_self_url: 'https://www.google.com/contact/13',
      google_edit_url: 'https://www.google.com/contact/13/1',
      google_synced_at: '2026-01-01T00:00:10.000Z',
    }));
    const db = new FakeSyncDb(rows);
    const { gateway, calls } = fakeGoogle();

    const first = await syncContacts(db as unknown as Database, gateway, {}, now);
    expect(first).toMatchObject({
      created: 10,
      updated: 0,
      deleted: 0,
      skipped: 1,
      failed: 0,
      processed: 10,
      has_more: true,
      next_after_id: 10,
      remaining: 2,
    });
    expect(calls).toHaveLength(10);

    const second = await syncContacts(db as unknown as Database, gateway, { afterId: first.next_after_id! }, now);
    expect(second).toMatchObject({
      created: 2,
      skipped: 0,
      failed: 0,
      processed: 2,
      has_more: false,
      next_after_id: null,
      remaining: 0,
    });
    expect(calls).toHaveLength(12);
    expect(db.rows.slice(0, 12).every((contact) => Boolean(contact.google_id))).toBe(true);
  });

  it('moves past failed contacts in the cursor so later contacts still sync', async () => {
    const db = new FakeSyncDb([row(1), row(2, { email: 'bad@example.com' }), row(3)]);
    const { gateway } = fakeGoogle(new Set(['bad@example.com']));

    const first = await syncContacts(db as unknown as Database, gateway, { limit: 2 }, now);
    expect(first).toMatchObject({
      created: 1,
      failed: 1,
      processed: 2,
      has_more: true,
      next_after_id: 2,
      remaining: 1,
    });
    expect(first.failures[0]).toMatchObject({ id: 2, email: 'bad@example.com', action: 'create' });

    const second = await syncContacts(db as unknown as Database, gateway, { afterId: first.next_after_id!, limit: 2 }, now);
    expect(second).toMatchObject({
      created: 1,
      failed: 0,
      processed: 1,
      has_more: false,
      next_after_id: null,
      remaining: 0,
    });
    expect(isPending(db.rows[1])).toBe(true);

    // A new pass from the start retries the failed contact.
    const retry = fakeGoogle();
    const third = await syncContacts(db as unknown as Database, retry.gateway, { afterId: 0 }, now);
    expect(third).toMatchObject({ created: 1, failed: 0, processed: 1, has_more: false });
    expect(isPending(db.rows[1])).toBe(false);
  });

  it('reports no work and all skipped rows when nothing is pending', async () => {
    const db = new FakeSyncDb([
      row(1, {
        google_id: 'google-1',
        google_self_url: 'https://www.google.com/contact/1',
        google_edit_url: 'https://www.google.com/contact/1/1',
        google_synced_at: '2026-01-01T00:00:10.000Z',
      }),
      row(2, { active: 0 }),
    ]);
    const { gateway, calls } = fakeGoogle();

    const result = await syncContacts(db as unknown as Database, gateway, {}, now);
    expect(result).toMatchObject({
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 2,
      failed: 0,
      processed: 0,
      has_more: false,
      next_after_id: null,
      remaining: 0,
    });
    expect(calls).toHaveLength(0);
  });
});
