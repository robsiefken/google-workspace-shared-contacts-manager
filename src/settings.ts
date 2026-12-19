import { getGoogleSettingsRow } from './db';
import { isGoogleDomain, type GoogleMethod, type GoogleSetup } from './google';
import type { Env, GoogleSettingsRow } from './types';

const MAX_FIELD_LENGTH = 2048;

export interface PublicGoogleSettings {
  domain: string;
  clientId: string;
  hasClientSecret: boolean;
  hasRefreshToken: boolean;
  stored: boolean;
  configured: boolean;
  method: GoogleMethod | null;
  problems: string[];
}

export type GoogleSettingsValues = Omit<GoogleSettingsRow, 'allowed_emails' | 'updated_at'>;

export type GoogleSettingsValidation =
  | { ok: true; value: GoogleSettingsValues }
  | { ok: false; fields: Record<string, string>; message: string };

/** Saved settings override .dev.vars one field at a time when they are not empty. */
export function applyGoogleSettingsRow(env: Env, row: GoogleSettingsRow | null): Env {
  if (!row) return env;
  return {
    ...env,
    GOOGLE_DOMAIN: row.domain || env.GOOGLE_DOMAIN,
    GOOGLE_CLIENT_ID: row.client_id || env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: row.client_secret || env.GOOGLE_CLIENT_SECRET,
    GOOGLE_REFRESH_TOKEN: row.refresh_token || env.GOOGLE_REFRESH_TOKEN,
  };
}

export async function loadEffectiveEnv(env: Env): Promise<Env> {
  return applyGoogleSettingsRow(env, await getGoogleSettingsRow(env.DB));
}

/** True when the environment has enough Google values to count as configured. */
export function hasGoogleSetupConfig(env: Env): boolean {
  const domain = (env.GOOGLE_DOMAIN ?? '').trim();
  const oauth = Boolean((env.GOOGLE_CLIENT_ID ?? '').trim() && (env.GOOGLE_CLIENT_SECRET ?? '').trim());
  const serviceAccount = Boolean(
    (env.GOOGLE_SERVICE_ACCOUNT_EMAIL ?? '').trim() &&
      (env.GOOGLE_PRIVATE_KEY ?? '').trim() &&
      (env.GOOGLE_ADMIN_EMAIL ?? '').trim(),
  );
  return Boolean(domain && (oauth || serviceAccount));
}

/** Signed-out GET and PUT are open only when no Google configuration exists. */
export function googleSettingsNeedsSignIn(hasStoredSettings: boolean, hasGoogleConfig: boolean): boolean {
  return hasStoredSettings || hasGoogleConfig;
}

export function toPublicGoogleSettings(effectiveEnv: Env, setup: GoogleSetup, stored: boolean): PublicGoogleSettings {
  return {
    domain: (effectiveEnv.GOOGLE_DOMAIN ?? '').trim().toLowerCase(),
    clientId: (effectiveEnv.GOOGLE_CLIENT_ID ?? '').trim(),
    hasClientSecret: Boolean((effectiveEnv.GOOGLE_CLIENT_SECRET ?? '').trim()),
    hasRefreshToken: Boolean((effectiveEnv.GOOGLE_REFRESH_TOKEN ?? '').trim()),
    stored,
    configured: setup.configured,
    method: setup.method,
    problems: setup.problems,
  };
}

export function validateGoogleSettingsInput(
  raw: Record<string, unknown>,
  existing: GoogleSettingsRow | null,
  env?: Env,
): GoogleSettingsValidation {
  const fields: Record<string, string> = {};
  const text = (key: string): string => (typeof raw[key] === 'string' ? (raw[key] as string).trim() : '');
  const checkLength = (key: string, value: string, label: string): void => {
    if (value.length > MAX_FIELD_LENGTH) fields[key] = `${label} is too long.`;
  };

  const domain = text('domain').toLowerCase();
  if (!domain) fields.domain = 'Enter your Google Workspace domain.';
  else if (!isGoogleDomain(domain)) fields.domain = 'Use a domain name such as example.com.';

  const clientId = text('client_id');
  if (!clientId) fields.client_id = 'Enter the OAuth client ID.';
  else checkLength('client_id', clientId, 'The client ID');

  const savedSecret = existing?.client_secret || env?.GOOGLE_CLIENT_SECRET || '';
  const clientSecret = text('client_secret') || savedSecret;
  if (!clientSecret) fields.client_secret = 'Enter the OAuth client secret.';
  else checkLength('client_secret', clientSecret, 'The client secret');

  const savedRefreshToken = existing?.refresh_token || env?.GOOGLE_REFRESH_TOKEN || '';
  const refreshToken = text('refresh_token') || savedRefreshToken;
  if (!refreshToken) fields.refresh_token = 'Enter the OAuth refresh token.';
  else checkLength('refresh_token', refreshToken, 'The refresh token');

  if (Object.keys(fields).length > 0) {
    return { ok: false, fields, message: 'Check the Google settings.' };
  }
  return {
    ok: true,
    value: { domain, client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken },
  };
}
