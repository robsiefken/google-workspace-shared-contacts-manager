import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getGoogleSettingsRow, saveGoogleSettingsRow } from '../src/db';
import { resolveGoogleConfig } from '../src/google';
import {
  applyGoogleSettingsRow,
  googleSettingsNeedsSignIn,
  loadEffectiveEnv,
  toPublicGoogleSettings,
  validateGoogleSettingsInput,
} from '../src/settings';
import { LocalDatabase, migrateDatabase } from '../src/sqlite';
import type { Env, GoogleSettingsRow } from '../src/types';
import { DatabaseSync } from 'node:sqlite';

const PROJECT_MIGRATIONS = fileURLToPath(new URL('../migrations/', import.meta.url));

function memoryDb(): LocalDatabase {
  const db = new LocalDatabase(new DatabaseSync(':memory:'));
  migrateDatabase(db, PROJECT_MIGRATIONS);
  return db;
}

function makeEnv(db: LocalDatabase, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
    GOOGLE_DOMAIN: 'env.example.com',
    GOOGLE_CLIENT_ID: 'env-client-id',
    GOOGLE_CLIENT_SECRET: 'env-client-secret',
    GOOGLE_REFRESH_TOKEN: 'env-refresh-token',
    ...overrides,
  };
}

const savedRow: GoogleSettingsRow = {
  domain: 'saved.example.com',
  client_id: 'saved-client-id',
  client_secret: 'saved-client-secret',
  refresh_token: 'saved-refresh-token',
  updated_at: '2026-01-01T00:00:00.000Z',
};
const savedValues = {
  domain: savedRow.domain,
  client_id: savedRow.client_id,
  client_secret: savedRow.client_secret,
  refresh_token: savedRow.refresh_token,
};

describe('validateGoogleSettingsInput', () => {
  it('reports missing and malformed fields', () => {
    const result = validateGoogleSettingsInput({ domain: 'bad domain' }, null);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe('Check the Google settings.');
    expect(result.fields.domain).toContain('domain name');
    expect(result.fields.client_id).toBeTruthy();
    expect(result.fields.client_secret).toBeTruthy();
    expect(result.fields.refresh_token).toBeTruthy();
  });

  it('normalizes values and keeps saved secrets when secret fields are blank', () => {
    const result = validateGoogleSettingsInput(
      {
        domain: ' Example.COM ',
        client_id: ' client-id ',
        client_secret: '',
        refresh_token: '   ',
      },
      savedRow,
    );
    expect(result).toEqual({
      ok: true,
      value: {
        domain: 'example.com',
        client_id: 'client-id',
        client_secret: 'saved-client-secret',
        refresh_token: 'saved-refresh-token',
      },
    });
  });

  it('keeps env secrets when secret fields are blank and no row is saved', () => {
    const env = makeEnv(memoryDb());
    const result = validateGoogleSettingsInput(
      { domain: 'example.com', client_id: 'client-id', client_secret: '', refresh_token: '' },
      null,
      env,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.client_secret).toBe('env-client-secret');
    expect(result.value.refresh_token).toBe('env-refresh-token');
  });

  it('accepts new secrets', () => {
    const result = validateGoogleSettingsInput(
      {
        domain: 'example.com',
        client_id: 'new-client',
        client_secret: 'new-secret',
        refresh_token: 'new-refresh',
      },
      savedRow,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.client_secret).toBe('new-secret');
    expect(result.value.refresh_token).toBe('new-refresh');
  });
});

describe('Google settings sign-in gate', () => {
  it('allows signed-out GET and PUT only when no Google configuration exists', () => {
    expect(googleSettingsNeedsSignIn(false, false)).toBe(false);
    expect(googleSettingsNeedsSignIn(true, false)).toBe(true);
    expect(googleSettingsNeedsSignIn(false, true)).toBe(true);
    expect(googleSettingsNeedsSignIn(true, true)).toBe(true);
  });
});

describe('saved Google settings env and database', () => {
  it('merges stored values over .dev.vars one field at a time', () => {
    const env = makeEnv(memoryDb());
    const merged = applyGoogleSettingsRow(env, {
      ...savedRow,
      domain: '',
      client_secret: '',
    });
    expect(merged.GOOGLE_DOMAIN).toBe('env.example.com');
    expect(merged.GOOGLE_CLIENT_ID).toBe('saved-client-id');
    expect(merged.GOOGLE_CLIENT_SECRET).toBe('env-client-secret');
    expect(merged.GOOGLE_REFRESH_TOKEN).toBe('saved-refresh-token');
    expect(applyGoogleSettingsRow(env, null)).toBe(env);
  });

  it('saves one settings row and loads it back as the effective env', async () => {
    const db = memoryDb();
    const env = makeEnv(db);
    expect(await getGoogleSettingsRow(db)).toBeNull();

    await saveGoogleSettingsRow(db, savedValues, '2026-01-01T00:00:00.000Z');
    expect(await getGoogleSettingsRow(db)).toEqual(savedRow);

    await saveGoogleSettingsRow(db, { ...savedValues, domain: 'next.example.com' }, '2026-01-02T00:00:00.000Z');
    const row = await getGoogleSettingsRow(db);
    expect(row?.domain).toBe('next.example.com');
    expect(row?.updated_at).toBe('2026-01-02T00:00:00.000Z');

    const effective = await loadEffectiveEnv(env);
    expect(effective.GOOGLE_DOMAIN).toBe('next.example.com');
    expect(effective.GOOGLE_CLIENT_ID).toBe('saved-client-id');
  });

  it('returns public settings without secret values', async () => {
    const db = memoryDb();
    const env = makeEnv(db);
    await saveGoogleSettingsRow(db, savedValues, savedRow.updated_at);
    const effective = await loadEffectiveEnv(env);
    const { setup } = resolveGoogleConfig(effective);
    expect(setup.configured).toBe(true);

    const pub = toPublicGoogleSettings(effective, setup, true);
    expect(pub).toEqual({
      domain: 'saved.example.com',
      clientId: 'saved-client-id',
      hasClientSecret: true,
      hasRefreshToken: true,
      stored: true,
      configured: true,
      method: 'oauth_refresh_token',
      problems: [],
    });
    expect('client_secret' in pub).toBe(false);
    expect('refresh_token' in pub).toBe(false);
    expect('clientSecret' in pub).toBe(false);
    expect('refreshToken' in pub).toBe(false);
  });
});
