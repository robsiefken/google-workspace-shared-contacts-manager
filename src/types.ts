export interface DatabaseStatement {
  bind(...values: unknown[]): DatabaseStatement;
  first<T>(column?: string): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta: { changes?: number; last_row_id?: number } }>;
}

export interface Database {
  prepare(sql: string): DatabaseStatement;
  batch(statements: DatabaseStatement[]): Promise<unknown[]>;
}

export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  DB: Database;
  ASSETS: AssetFetcher;

  /** Google Workspace domain, for example example.com. */
  GOOGLE_DOMAIN?: string;

  /** OAuth client with a refresh token for a super admin. Scope: https://www.google.com/m8/feeds */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;

  /** Alternative: a service account with domain-wide delegation. */
  GOOGLE_SERVICE_ACCOUNT_EMAIL?: string;
  GOOGLE_PRIVATE_KEY?: string;
  GOOGLE_ADMIN_EMAIL?: string;

  /** Test hooks only. Leave unset in production. */
  GOOGLE_API_BASE_URL?: string;
  GOOGLE_TOKEN_URL?: string;
}

export interface AdminAccountRow {
  id: number;
  username: string;
  password_hash: string;
  must_change_password: number;
  updated_at: string;
}

export interface LoginAttemptRow {
  client_key: string;
  failures: number;
  window_started_at: number;
  blocked_until: number;
}

export interface GoogleSettingsRow {
  domain: string;
  client_id: string;
  client_secret: string;
  refresh_token: string;
  updated_at: string;
}

export interface ContactRow {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  department: string;
  active: number;
  google_id: string | null;
  google_self_url: string | null;
  google_edit_url: string | null;
  google_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export type SyncState = 'synced' | 'pending_create' | 'pending_update' | 'pending_delete' | 'none';

export interface ContactDto {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  department: string;
  active: boolean;
  google_id: string | null;
  google_synced_at: string | null;
  created_at: string;
  updated_at: string;
  sync_state: SyncState;
}
