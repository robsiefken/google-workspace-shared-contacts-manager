import { CsvError, MAX_CSV_BYTES, contactsToCsv, importContactsCsv } from './csv';
import { hashPassword, normalizeUsername, validateNewPassword, verifyPassword } from './admin';
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  createSessionToken,
  isSecureRequest,
  readCookie,
  sessionCookie,
  sessionTokenHash,
} from './auth';
import {
  fieldsEqual,
  fieldsFromRow,
  toContactDto,
  validateContactFields,
} from './contacts';
import {
  acquireGoogleOperationLock,
  deleteAllSessionsRow,
  deleteExpiredSessions,
  deleteLoginAttemptRow,
  deleteSessionRow,
  deleteUnlinkedContactRow,
  getAdminAccountRow,
  getContactRowById,
  getGoogleSettingsRow,
  getLoginAttemptRow,
  getSessionExpiry,
  insertContactRow,
  saveGoogleSettingsRow,
  insertSessionRow,
  isUniqueConstraintError,
  listContactRows,
  releaseGoogleOperationLock,
  saveLoginAttemptRow,
  setAdminPasswordRow,
  setScheduledSyncEnabledRow,
  updateContactRow,
  updateContactStatusRow,
} from './db';
import {
  GoogleApiError,
  GoogleConfigError,
  GoogleContactsClient,
  resolveGoogleConfig,
  type GoogleSetup,
} from './google';
import { GOOGLE_OPERATION_LOCK_MS, getScheduledSyncState, runScheduledSync } from './schedule';
import {
  applyGoogleSettingsRow,
  googleSettingsNeedsSignIn,
  hasGoogleSetupConfig,
  loadEffectiveEnv,
  toPublicGoogleSettings,
  validateGoogleSettingsInput,
} from './settings';
import { importContacts, syncContacts, type GoogleGateway } from './sync';
import type { ContactDto, ContactRow, Env } from './types';

const MAX_BODY_BYTES = 64 * 1024;
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  return new Response(JSON.stringify(data), { status, headers });
}

function errorResponse(message: string, status: number, extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ error: message, ...extra }, status);
}

function methodNotAllowed(allowed: string): Response {
  return jsonResponse({ error: 'Method not allowed.' }, 405, { Allow: allowed });
}

type BodyResult = { ok: true; value: unknown } | { ok: false; response: Response };
type TextBodyResult = { ok: true; value: string } | { ok: false; response: Response };

async function readTextBody(request: Request, maxBytes: number, tooLargeMessage: string): Promise<TextBodyResult> {
  const declared = Number(request.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, response: errorResponse(tooLargeMessage, 413) };
  }
  if (!request.body) return { ok: true, value: '' };

  // Read with a running byte cap so a chunked body cannot use extra memory.
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, response: errorResponse(tooLargeMessage, 413) };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, value: new TextDecoder().decode(bytes) };
}

async function readJsonBody(request: Request): Promise<BodyResult> {
  const body = await readTextBody(request, MAX_BODY_BYTES, 'The request body is too large.');
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(body.value) as unknown };
  } catch {
    return { ok: false, response: errorResponse('Send valid JSON in the request body.', 400) };
  }
}

/** For endpoints that accept no body as "start from the beginning". */
async function readOptionalJsonBody(request: Request): Promise<BodyResult> {
  const body = await readTextBody(request, MAX_BODY_BYTES, 'The request body is too large.');
  if (!body.ok) return body;
  if (!body.value.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(body.value) as unknown };
  } catch {
    return { ok: false, response: errorResponse('Send valid JSON in the request body.', 400) };
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parsePositiveId(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function contactResponse(row: ContactRow): { contact: ContactDto } {
  return { contact: toContactDto(row) };
}

async function requestSessionHash(request: Request): Promise<string | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  return await sessionTokenHash(token);
}

async function isSessionHashValid(env: Env, tokenHash: string): Promise<boolean> {
  const expiresAt = await getSessionExpiry(env.DB, tokenHash);
  if (expiresAt === null) return false;
  if (expiresAt <= Date.now()) {
    await deleteSessionRow(env.DB, tokenHash);
    return false;
  }
  return true;
}

async function hasValidSession(request: Request, env: Env): Promise<boolean> {
  const tokenHash = await requestSessionHash(request);
  return tokenHash ? await isSessionHashValid(env, tokenHash) : false;
}

type GatewayResult =
  | { ok: true; google: GoogleGateway; setup: GoogleSetup }
  | { ok: false; response: Response; setup: GoogleSetup };

function makeGateway(env: Env): GatewayResult {
  const { config, setup } = resolveGoogleConfig(env);
  if (!config) {
    const problem = setup.problems[0] ?? 'Google credentials are not set.';
    return {
      ok: false,
      setup,
      response: errorResponse(`Google is not ready. ${problem}`, 503, { setup }),
    };
  }
  return { ok: true, google: new GoogleContactsClient(config), setup };
}

/** Run one Import or Sync. The shared lease stops manual and scheduled runs from overlapping. */
async function handleGoogleOperation(
  env: Env,
  run: (google: GoogleGateway) => Promise<Response>,
): Promise<Response> {
  const gateway = makeGateway(env);
  if (!gateway.ok) return gateway.response;
  const lockToken = crypto.randomUUID();
  if (!(await acquireGoogleOperationLock(env.DB, Date.now(), GOOGLE_OPERATION_LOCK_MS, lockToken))) {
    return errorResponse('Another Google import or sync is already running. Try again in a moment.', 409);
  }
  try {
    return await run(gateway.google);
  } finally {
    await releaseGoogleOperationLock(env.DB, lockToken);
  }
}

async function authenticatedSessionBody(env: Env): Promise<Record<string, unknown>> {
  const { setup } = resolveGoogleConfig(env);
  const setupSaved = Boolean(await getGoogleSettingsRow(env.DB));
  const mustChange = await mustChangePassword(env);
  const body: Record<string, unknown> = {
    authenticated: true,
    setupConfigured: hasGoogleSetupConfig(env),
    setupSaved,
    mustChangePassword: mustChange,
  };
  // Keep Google setup details private until the default password is changed.
  if (!mustChange) body.setup = { google: setup };
  return body;
}

async function handleSessionStatus(request: Request, env: Env): Promise<Response> {
  if (!(await hasValidSession(request, env))) {
    // Keep Google setup details private until the admin signs in.
    const setupSaved = Boolean(await getGoogleSettingsRow(env.DB));
    return jsonResponse({ authenticated: false, setupConfigured: hasGoogleSetupConfig(env), setupSaved });
  }
  return jsonResponse(await authenticatedSessionBody(env));
}

const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 10;
// One local admin account: throttle sign-in for that account, not per spoofable client header.
const LOGIN_ATTEMPT_KEY = 'local-admin';

function passwordChangeRequired(): Response {
  return errorResponse('Change the default password before you continue.', 403, { code: 'password_change_required' });
}

async function mustChangePassword(env: Env): Promise<boolean> {
  const account = await getAdminAccountRow(env.DB);
  return Boolean(account?.must_change_password);
}

async function startLocalSession(env: Env, url: URL): Promise<{ token: string; cookie: string }> {
  await deleteExpiredSessions(env.DB, Date.now());
  const token = createSessionToken();
  const tokenHash = await sessionTokenHash(token);
  await insertSessionRow(env.DB, tokenHash, Date.now() + SESSION_TTL_SECONDS * 1000, new Date().toISOString());
  return { token, cookie: sessionCookie(token, SESSION_TTL_SECONDS, isSecureRequest(url)) };
}

async function handleLocalLogin(request: Request, env: Env, url: URL): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const raw = asObject(body.value);
  if (!raw) return errorResponse('Send a JSON object with user name and password.', 400);
  const username = normalizeUsername(raw.username);
  const password = typeof raw.password === 'string' ? raw.password : '';
  if (!username || !password) return errorResponse('Enter your user name and password.', 400);

  const now = Date.now();
  const clientKey = LOGIN_ATTEMPT_KEY;
  let attempt = await getLoginAttemptRow(env.DB, clientKey);
  if (attempt && now - Number(attempt.window_started_at) > LOGIN_FAILURE_WINDOW_MS && Number(attempt.blocked_until) <= now) {
    attempt = null;
  }
  if (attempt && Number(attempt.blocked_until) > now) {
    const minutes = Math.max(1, Math.ceil((Number(attempt.blocked_until) - now) / 60000));
    return jsonResponse(
      { error: `Too many sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` },
      429,
      { 'Retry-After': String(minutes * 60) },
    );
  }

  const account = await getAdminAccountRow(env.DB);
  // Always run the hash check so a wrong user name and a wrong password take the same time.
  const passwordOk = account ? await verifyPassword(password, account.password_hash) : false;
  const valid = Boolean(account) && normalizeUsername(account?.username) === username && passwordOk;
  if (!valid) {
    const failures = (attempt ? Number(attempt.failures) : 0) + 1;
    const windowStartedAt = attempt ? Number(attempt.window_started_at) : now;
    await saveLoginAttemptRow(env.DB, {
      client_key: clientKey,
      failures,
      window_started_at: windowStartedAt,
      blocked_until: failures >= MAX_LOGIN_FAILURES ? now + LOGIN_BLOCK_MS : 0,
    });
    return errorResponse('User name or password is incorrect.', 401);
  }

  await deleteLoginAttemptRow(env.DB, clientKey);
  const session = await startLocalSession(env, url);
  console.log(`Local sign-in: ${username}`);
  return jsonResponse(await authenticatedSessionBody(env), 200, { 'Set-Cookie': session.cookie });
}

async function handleLocalChangePassword(request: Request, env: Env, url: URL): Promise<Response> {
  const currentHash = await requestSessionHash(request);
  if (!currentHash || !(await isSessionHashValid(env, currentHash))) return errorResponse('Sign in to continue.', 401);
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const raw = asObject(body.value);
  if (!raw) return errorResponse('Send a JSON object with a new password.', 400);
  const account = await getAdminAccountRow(env.DB);
  if (!account) return errorResponse('The local admin account is missing. Apply the database migrations.', 500);
  const forcedChange = Boolean(Number(account.must_change_password));
  if (!forcedChange) {
    const currentPassword = typeof raw.current_password === 'string' ? raw.current_password : '';
    if (!currentPassword) {
      return errorResponse('Enter your current password.', 400, { fields: { current_password: 'Enter your current password.' } });
    }
    if (!(await verifyPassword(currentPassword, account.password_hash))) {
      return errorResponse('Current password is incorrect.', 400, {
        fields: { current_password: 'Current password is incorrect.' },
      });
    }
  }
  const problem = validateNewPassword(raw.new_password, account.username);
  if (problem) return errorResponse(problem, 400, { fields: { new_password: problem } });

  const passwordHash = await hashPassword(raw.new_password as string);
  await setAdminPasswordRow(env.DB, passwordHash, new Date().toISOString());
  // Invalidate every other session before creating the new session.
  await deleteAllSessionsRow(env.DB);
  const session = await startLocalSession(env, url);
  return jsonResponse(await authenticatedSessionBody(env), 200, { 'Set-Cookie': session.cookie });
}

async function handleLogout(request: Request, env: Env, url: URL): Promise<Response> {
  const tokenHash = await requestSessionHash(request);
  if (tokenHash) {
    await deleteSessionRow(env.DB, tokenHash);
  }
  return jsonResponse(
    { ok: true },
    200,
    { 'Set-Cookie': sessionCookie('', 0, isSecureRequest(url)) },
  );
}

async function handleListContacts(env: Env): Promise<Response> {
  const rows = await listContactRows(env.DB);
  return jsonResponse({ contacts: rows.map(toContactDto) });
}

async function handleGetGoogleSettings(env: Env): Promise<Response> {
  const row = await getGoogleSettingsRow(env.DB);
  const { setup } = resolveGoogleConfig(env);
  return jsonResponse({ settings: toPublicGoogleSettings(env, setup, Boolean(row)), setup });
}

async function handlePutGoogleSettings(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const raw = asObject(body.value);
  if (!raw) return errorResponse('Send a JSON object with Google OAuth settings.', 400);

  const existing = await getGoogleSettingsRow(env.DB);
  const validated = validateGoogleSettingsInput(raw, existing, env);
  if (!validated.ok) return errorResponse(validated.message, 400, { fields: validated.fields });

  const updatedAt = new Date().toISOString();
  await saveGoogleSettingsRow(env.DB, validated.value, updatedAt);
  const effectiveEnv = applyGoogleSettingsRow(env, { ...validated.value, updated_at: updatedAt });
  const { setup } = resolveGoogleConfig(effectiveEnv);
  return jsonResponse({ settings: toPublicGoogleSettings(effectiveEnv, setup, true), setup });
}

async function handleGetSchedule(env: Env): Promise<Response> {
  return jsonResponse({ schedule: await getScheduledSyncState(env.DB) });
}

async function handleUpdateSchedule(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const raw = asObject(body.value);
  if (!raw || typeof raw.enabled !== 'boolean') {
    return errorResponse('Send a JSON object with an enabled true/false value.', 400);
  }
  await setScheduledSyncEnabledRow(env.DB, raw.enabled);
  return jsonResponse({ schedule: await getScheduledSyncState(env.DB) });
}

async function handleCsvExport(env: Env): Promise<Response> {
  const rows = await listContactRows(env.DB);
  const csv = contactsToCsv(rows.map(toContactDto));
  const filename = `shared-contacts-${new Date().toISOString().slice(0, 10)}.csv`;
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}

async function handleCsvImport(request: Request, env: Env): Promise<Response> {
  const body = await readTextBody(request, MAX_CSV_BYTES, 'The CSV file is too large. The limit is 1 MB.');
  if (!body.ok) return body.response;
  try {
    const summary = await importContactsCsv(env.DB, body.value);
    return jsonResponse({ ok: true, summary });
  } catch (error) {
    if (error instanceof CsvError) return errorResponse(error.message, 400);
    throw error;
  }
}

async function handleGoogleImport(request: Request, env: Env): Promise<Response> {
  const body = await readOptionalJsonBody(request);
  if (!body.ok) return body.response;
  const raw = asObject(body.value);
  if (!raw) return errorResponse('Send a JSON object with an optional page_url, or no body.', 400);

  let pageUrl: string | null = null;
  if (raw.page_url !== undefined && raw.page_url !== null) {
    if (typeof raw.page_url !== 'string' || raw.page_url.trim().length === 0 || raw.page_url.length > 2048) {
      return errorResponse('page_url must be a contacts feed URL from the last import batch.', 400);
    }
    pageUrl = raw.page_url;
  }

  return await handleGoogleOperation(env, async (google) => {
    const summary = await importContacts(env.DB, google, { pageUrl });
    return jsonResponse({ ok: true, summary });
  });
}

async function handleGoogleSync(request: Request, env: Env): Promise<Response> {
  const body = await readOptionalJsonBody(request);
  if (!body.ok) return body.response;
  const raw = asObject(body.value);
  if (!raw) return errorResponse('Send a JSON object with an optional after_id, or no body.', 400);

  let afterId = 0;
  if (raw.after_id !== undefined && raw.after_id !== null) {
    if (typeof raw.after_id !== 'number' || !Number.isSafeInteger(raw.after_id) || raw.after_id < 0) {
      return errorResponse('after_id must be a non-negative whole number.', 400);
    }
    afterId = raw.after_id;
  }

  return await handleGoogleOperation(env, async (google) => {
    const summary = await syncContacts(env.DB, google, { afterId });
    return jsonResponse({ ok: true, summary });
  });
}

async function handleCreateContact(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const raw = asObject(body.value);
  if (!raw) return errorResponse('Send a JSON object with contact fields.', 400);

  let active = true;
  if (raw.active !== undefined) {
    if (typeof raw.active !== 'boolean') {
      return errorResponse('Check the contact fields.', 400, { fields: { active: 'Status must be true or false.' } });
    }
    active = raw.active;
  }

  const validated = validateContactFields(raw);
  if (!validated.ok) return errorResponse('Check the contact fields.', 400, { fields: validated.errors });

  let id: number;
  try {
    id = await insertContactRow(env.DB, validated.value, active, new Date().toISOString());
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return errorResponse('A contact with this email address already exists.', 409, {
        fields: { email: 'This email address is already in the list.' },
      });
    }
    throw error;
  }

  const row = await getContactRowById(env.DB, id);
  if (!row) throw new Error('The new contact could not be read back.');
  return jsonResponse(contactResponse(row), 201);
}

async function handleUpdateContact(request: Request, env: Env, id: number): Promise<Response> {
  const existing = await getContactRowById(env.DB, id);
  if (!existing) return errorResponse('Contact not found.', 404);

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const raw = asObject(body.value);
  if (!raw) return errorResponse('Send a JSON object with contact fields.', 400);

  let active = existing.active === 1;
  if (raw.active !== undefined) {
    if (typeof raw.active !== 'boolean') {
      return errorResponse('Check the contact fields.', 400, { fields: { active: 'Status must be true or false.' } });
    }
    active = raw.active;
  }

  const validated = validateContactFields(raw);
  if (!validated.ok) return errorResponse('Check the contact fields.', 400, { fields: validated.errors });

  const fields = validated.value;
  if (fieldsEqual(fields, fieldsFromRow(existing)) && active === (existing.active === 1)) {
    return jsonResponse(contactResponse(existing));
  }

  try {
    await updateContactRow(env.DB, id, fields, active, new Date().toISOString());
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return errorResponse('A contact with this email address already exists.', 409, {
        fields: { email: 'This email address is already in the list.' },
      });
    }
    throw error;
  }

  const updated = await getContactRowById(env.DB, id);
  if (!updated) throw new Error('The contact could not be read back after update.');
  return jsonResponse(contactResponse(updated));
}

async function handleUpdateStatus(request: Request, env: Env, id: number): Promise<Response> {
  const existing = await getContactRowById(env.DB, id);
  if (!existing) return errorResponse('Contact not found.', 404);

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const raw = asObject(body.value);
  if (!raw || typeof raw.active !== 'boolean') {
    return errorResponse('Send a JSON object with an active true/false value.', 400);
  }

  if ((existing.active === 1) === raw.active) return jsonResponse(contactResponse(existing));

  await updateContactStatusRow(env.DB, id, raw.active, new Date().toISOString());
  const updated = await getContactRowById(env.DB, id);
  if (!updated) throw new Error('The contact could not be read back after the status change.');
  return jsonResponse(contactResponse(updated));
}

async function handleDeleteContact(env: Env, id: number): Promise<Response> {
  const existing = await getContactRowById(env.DB, id);
  if (!existing) return errorResponse('Contact not found.', 404);
  if (existing.google_id) {
    return errorResponse(
      'This contact is linked to Google. Mark it inactive and run Sync to remove it from Google first.',
      409,
    );
  }

  const deleted = await deleteUnlinkedContactRow(env.DB, id);
  if (!deleted) {
    return errorResponse(
      'This contact could not be deleted because it is linked to Google. Mark it inactive and run Sync first.',
      409,
    );
  }
  return jsonResponse({ ok: true });
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);

  // Block cross-site state-changing requests. Same-origin fetch sends this header.
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) {
      return errorResponse('Cross-origin requests are not allowed.', 403);
    }
  }

  // Saved Google settings override .dev.vars values for this request.
  env = await loadEffectiveEnv(env);

  if (path === '/api/session') {
    if (method !== 'GET') return methodNotAllowed('GET');
    return await handleSessionStatus(request, env);
  }

  if (path === '/api/auth/local/login') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return await handleLocalLogin(request, env, url);
  }

  if (path === '/api/auth/local/change-password') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return await handleLocalChangePassword(request, env, url);
  }

  if (path === '/api/logout') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return await handleLogout(request, env, url);
  }

  // The first Google setup can be saved from the login screen while no Google configuration exists.
  if (path === '/api/settings/google') {
    if (method !== 'GET' && method !== 'PUT') return methodNotAllowed('GET, PUT');
    const signedIn = await hasValidSession(request, env);
    if (signedIn && (await mustChangePassword(env))) return passwordChangeRequired();
    if (!signedIn) {
      const existing = await getGoogleSettingsRow(env.DB);
      if (googleSettingsNeedsSignIn(Boolean(existing), hasGoogleSetupConfig(env))) {
        return errorResponse('Sign in to continue.', 401);
      }
    }
    if (method === 'GET') return await handleGetGoogleSettings(env);
    return await handlePutGoogleSettings(request, env);
  }

  // Everything below needs a valid admin session and a changed default password.
  if (!(await hasValidSession(request, env))) return errorResponse('Sign in to continue.', 401);
  if (await mustChangePassword(env)) return passwordChangeRequired();

  if (path === '/api/contacts') {
    if (method === 'GET') return await handleListContacts(env);
    if (method === 'POST') return await handleCreateContact(request, env);
    return methodNotAllowed('GET, POST');
  }

  if (path === '/api/schedule') {
    if (method === 'GET') return await handleGetSchedule(env);
    if (method === 'PUT') return await handleUpdateSchedule(request, env);
    return methodNotAllowed('GET, PUT');
  }

  if (path === '/api/csv/export') {
    if (method !== 'GET') return methodNotAllowed('GET');
    return await handleCsvExport(env);
  }

  if (path === '/api/csv/import') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return await handleCsvImport(request, env);
  }

  const statusMatch = path.match(/^\/api\/contacts\/([^/]+)\/status$/);
  if (statusMatch) {
    if (method !== 'PATCH') return methodNotAllowed('PATCH');
    const id = parsePositiveId(statusMatch[1]);
    if (id === null) return errorResponse('Contact not found.', 404);
    return await handleUpdateStatus(request, env, id);
  }

  const contactMatch = path.match(/^\/api\/contacts\/([^/]+)$/);
  if (contactMatch) {
    const id = parsePositiveId(contactMatch[1]);
    if (id === null) return errorResponse('Contact not found.', 404);
    if (method === 'PUT') return await handleUpdateContact(request, env, id);
    if (method === 'DELETE') return await handleDeleteContact(env, id);
    return methodNotAllowed('PUT, DELETE');
  }

  if (path === '/api/import') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return await handleGoogleImport(request, env);
  }

  if (path === '/api/sync') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return await handleGoogleSync(request, env);
  }

  return errorResponse('Not found.', 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let response: Response;
    try {
      response = await route(request, env);
    } catch (error) {
      if (error instanceof GoogleApiError) {
        response = errorResponse(error.message, 502);
      } else if (error instanceof GoogleConfigError) {
        response = errorResponse(error.message, 503);
      } else {
        console.error('Unhandled request error:', error instanceof Error ? error.message : error);
        response = errorResponse('Something went wrong on the server. Try again.', 500);
      }
    }
    return withSecurityHeaders(response);
  },

  async scheduled(env: Env): Promise<void> {
    try {
      const effectiveEnv = await loadEffectiveEnv(env);
      const result = await runScheduledSync(effectiveEnv.DB, () => {
        const gateway = makeGateway(effectiveEnv);
        if (!gateway.ok) {
          return { google: null, problem: gateway.setup.problems[0] ?? 'Google credentials are not set.' };
        }
        return { google: gateway.google, problem: null };
      });
      if (!result.ran) {
        if (result.reason === 'busy') {
          console.log('Scheduled sync skipped: another Google import or sync is already running.');
        }
        return;
      }
      if (result.status === 'error') {
        console.error(`Scheduled sync failed: ${result.message ?? 'Unknown error'}`);
      } else {
        console.log(`Scheduled sync finished: ${result.message ?? ''}`);
      }
    } catch (error) {
      console.error('Scheduled sync crashed:', error instanceof Error ? error.message : error);
    }
  },
};
