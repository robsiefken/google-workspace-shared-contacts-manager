// End-to-end API check against the local server and dev/mock-google.mjs.
// Start both first:
//   npm run mock:google
//   npm run dev
// Then run: node dev/e2e-check.mjs

import { ALT_TEST_ADMIN_PASSWORD, changeLocalPassword, loginLocal, TEST_ADMIN_PASSWORD } from './local-admin.mjs';
import { clearLoginAttempts, resetAdminAccountToDefault, restoreSavedAdminAccount, takeSavedAdminAccount } from './saved-admin-account.mjs';
import { clearSavedGoogleSettings, restoreSavedGoogleSettings, takeSavedGoogleSettings } from './saved-google-settings.mjs';

const APP = process.env.APP_URL || 'http://127.0.0.1:8787';
let savedSettingsBackup = null;
let savedAdminBackup = null;
const MOCK = process.env.MOCK_GOOGLE_URL || 'http://127.0.0.1:8788';

let cookie = '';
let passed = 0;
const failures = [];

function check(condition, message) {
  if (condition) {
    passed += 1;
    console.log(`ok - ${message}`);
  } else {
    failures.push(message);
    console.error(`FAIL - ${message}`);
  }
}

async function api(path, { method = 'GET', body, rawBody, sendCookie = true, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (sendCookie && cookie) requestHeaders.Cookie = cookie;
  if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
  else if (rawBody !== undefined && !requestHeaders['Content-Type']) requestHeaders['Content-Type'] = 'text/csv; charset=utf-8';
  const response = await fetch(`${APP}${path}`, {
    method,
    headers: requestHeaders,
    body: body !== undefined ? JSON.stringify(body) : rawBody,
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: response.status, data, headers: response.headers };
}

async function mockState() {
  const response = await fetch(`${MOCK}/__mock/state`);
  return await response.json();
}

async function contacts() {
  const result = await api('/api/contacts');
  if (result.status !== 200) throw new Error(`GET /api/contacts returned ${result.status}`);
  return result.data.contacts;
}

async function csvExport(sendCookie = true) {
  const headers = {};
  if (sendCookie && cookie) headers.Cookie = cookie;
  const response = await fetch(`${APP}/api/csv/export`, { headers });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

async function byEmail(email) {
  return (await contacts()).find((contact) => contact.email === email) || null;
}

function emptyImportSummary() {
  return { total_from_google: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, skipped_contacts: [] };
}

function mergeImportSummary(total, batch) {
  total.total_from_google += Number(batch.total_from_google) || 0;
  total.inserted += Number(batch.inserted) || 0;
  total.updated += Number(batch.updated) || 0;
  total.unchanged += Number(batch.unchanged) || 0;
  total.skipped += Number(batch.skipped) || 0;
  for (const item of batch.skipped_contacts || []) {
    if (total.skipped_contacts.length < 50) total.skipped_contacts.push(item);
  }
  return total;
}

function emptySyncSummary() {
  return { created: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, failures: [], processed: 0, remaining: 0 };
}

function mergeSyncSummary(total, batch) {
  total.created += Number(batch.created) || 0;
  total.updated += Number(batch.updated) || 0;
  total.deleted += Number(batch.deleted) || 0;
  total.skipped += Number(batch.skipped) || 0;
  total.failed += Number(batch.failed) || 0;
  total.processed += Number(batch.processed) || 0;
  total.remaining = Number(batch.remaining) || 0;
  for (const item of batch.failures || []) {
    if (total.failures.length < 50) total.failures.push(item);
  }
  return total;
}

async function importAll() {
  const total = emptyImportSummary();
  const seenPages = new Set();
  let pageUrl = null;
  for (let page = 0; page < 1000; page += 1) {
    const result = await api('/api/import', { method: 'POST', body: pageUrl ? { page_url: pageUrl } : undefined });
    if (result.status !== 200) return result;
    const batch = result.data.summary || {};
    mergeImportSummary(total, batch);
    const nextUrl = batch.has_more && batch.next_page_url ? batch.next_page_url : null;
    if (!nextUrl) return { ...result, data: { ...result.data, summary: total } };
    if (nextUrl === pageUrl || seenPages.has(nextUrl)) throw new Error('importAll: Google returned a repeated page URL.');
    seenPages.add(nextUrl);
    pageUrl = nextUrl;
  }
  throw new Error('importAll: too many feed pages.');
}

async function syncAll() {
  const total = emptySyncSummary();
  let afterId = 0;
  for (let batchIndex = 0; batchIndex < 1000; batchIndex += 1) {
    const result = await api('/api/sync', { method: 'POST', body: afterId > 0 ? { after_id: afterId } : undefined });
    if (result.status !== 200) return result;
    const batch = result.data.summary || {};
    mergeSyncSummary(total, batch);
    if (!batch.has_more) return { ...result, data: { ...result.data, summary: total } };
    const nextAfter = Number(batch.next_after_id);
    if (!Number.isSafeInteger(nextAfter) || nextAfter <= afterId) throw new Error('syncAll: invalid next_after_id.');
    afterId = nextAfter;
  }
  throw new Error('syncAll: too many batches.');
}

/** Remove rows left by an earlier run, using only the public API. */
async function cleanupLocalData() {
  await api('/api/schedule', { method: 'PUT', body: { enabled: false } });
  const rows = await contacts();
  for (const contact of rows) {
    if (contact.active || contact.google_id) {
      await api(`/api/contacts/${contact.id}/status`, { method: 'PATCH', body: { active: false } });
    }
  }
  if (rows.length > 0) {
    const sync = await syncAll();
    if (sync.status !== 200) throw new Error(`Cleanup sync returned ${sync.status}: ${sync.data.error || ''}`);
  }

  for (const contact of await contacts()) {
    const result = await api(`/api/contacts/${contact.id}`, { method: 'DELETE' });
    if (result.status !== 200) throw new Error(`Could not clean local contact ${contact.email}: ${result.status}`);
  }
  if ((await contacts()).length !== 0) throw new Error('Local cleanup left contacts behind.');

  clearSavedGoogleSettings();
  await fetch(`${MOCK}/__mock/reset`, { method: 'POST' });
}

async function main() {
  savedSettingsBackup = takeSavedGoogleSettings();
  savedAdminBackup = takeSavedAdminAccount();
  resetAdminAccountToDefault();
  clearLoginAttempts();
  let result = await api('/api/contacts', { sendCookie: false });
  check(result.status === 401, 'contacts require sign in');

  result = await api('/api/schedule', { sendCookie: false });
  check(result.status === 401, 'schedule settings require sign in');

  result = await api('/api/settings/google', { sendCookie: false });
  check(result.status === 401, 'Google settings require sign in');

  result = await api('/api/settings/google', { method: 'PUT', body: {}, sendCookie: false });
  check(result.status === 401, 'saving Google settings requires sign in');

  result = await api('/api/csv/export', { sendCookie: false });
  check(result.status === 401, 'CSV export requires sign in');

  result = await api('/api/csv/import', { method: 'POST', rawBody: 'email,first_name\nx@example.com,X\n', sendCookie: false });
  check(result.status === 401, 'CSV import requires sign in');

  // --- Local admin sign-in and required password change ----------------------
  result = await api('/api/auth/local/change-password', {
    method: 'POST',
    body: { new_password: TEST_ADMIN_PASSWORD },
    sendCookie: false,
  });
  check(result.status === 401, 'password change requires sign in');

  result = await loginLocal(APP, 'admin', 'wrong-password');
  check(result.status === 401 && /incorrect/i.test(result.data.error || ''), 'local sign-in rejects a wrong password');

  for (let attempt = 0; attempt < 9; attempt += 1) {
    result = await loginLocal(APP, 'admin', 'wrong-password');
  }
  const locked = await api('/api/auth/local/login', {
    method: 'POST',
    body: { username: 'admin', password: 'password' },
    sendCookie: false,
  });
  check(
    result.status === 401 &&
      locked.status === 429 &&
      /Too many sign-in attempts/.test(locked.data.error || '') &&
      /15 minutes/.test(locked.data.error || '') &&
      locked.headers.get('retry-after') === '900',
    'ten failed local sign-in attempts lock sign-in for 15 minutes',
  );
  clearLoginAttempts();

  result = await loginLocal(APP);
  check(
    result.status === 200 &&
      result.data.authenticated === true &&
      result.data.mustChangePassword === true &&
      result.data.setup === undefined &&
      result.cookie.startsWith('contacts_session='),
    'default local admin sign-in works, requires a password change and hides Google setup details',
  );
  const forcedCookie = result.cookie;
  cookie = result.cookie;

  result = await api('/api/session');
  check(
    result.status === 200 && result.data.mustChangePassword === true && result.data.setup === undefined,
    'forced-change session hides Google setup details',
  );

  result = await api('/api/settings/google');
  check(
    result.status === 403 && result.data.code === 'password_change_required',
    'forced-change session cannot read Google settings',
  );

  result = await api('/api/contacts');
  check(
    result.status === 403 && result.data.code === 'password_change_required',
    'the default password blocks app APIs until it is changed',
  );

  result = await changeLocalPassword(APP, cookie, 'short');
  check(result.status === 400 && /at least 8/i.test(result.data.error || ''), 'password change rejects a short password');
  result = await changeLocalPassword(APP, cookie, 'password');
  check(result.status === 400 && /default password/i.test(result.data.error || ''), 'password change rejects the default password');
  result = await changeLocalPassword(APP, cookie, TEST_ADMIN_PASSWORD);
  check(
    result.status === 200 &&
      result.data.mustChangePassword === false &&
      result.cookie.startsWith('contacts_session=') &&
      result.cookie !== cookie,
    'password change accepts a new password and rotates the session',
  );
  const oldCookieResponse = await fetch(`${APP}/api/contacts`, { headers: { Cookie: forcedCookie } });
  check(oldCookieResponse.status === 401, 'password change invalidates the old session cookie');
  const firstChangedCookie = result.cookie;
  cookie = result.cookie;
  result = await api('/api/contacts');
  check(result.status === 200, 'the new password session can use the app APIs');

  result = await changeLocalPassword(APP, cookie, ALT_TEST_ADMIN_PASSWORD);
  check(
    result.status === 400 && /current password/i.test(result.data.error || '') && Boolean(result.data.fields?.current_password),
    'changing the password again requires the current password',
  );
  result = await changeLocalPassword(APP, cookie, ALT_TEST_ADMIN_PASSWORD, 'wrong-current-password');
  check(
    result.status === 400 && /current password is incorrect/i.test(result.data.error || ''),
    'changing the password rejects a wrong current password',
  );
  result = await api('/api/contacts');
  check(result.status === 200, 'a wrong current password keeps the signed-in session valid');
  result = await changeLocalPassword(APP, cookie, ALT_TEST_ADMIN_PASSWORD, TEST_ADMIN_PASSWORD);
  check(
    result.status === 200 &&
      result.data.mustChangePassword === false &&
      result.cookie.startsWith('contacts_session=') &&
      result.cookie !== firstChangedCookie,
    'signed-in password change accepts the current password and rotates the session',
  );
  const rotatedOldCookie = await fetch(`${APP}/api/contacts`, { headers: { Cookie: firstChangedCookie } });
  check(rotatedOldCookie.status === 401, 'signed-in password change invalidates the old session cookie');
  result = await loginLocal(APP, 'admin', TEST_ADMIN_PASSWORD);
  check(result.status === 401, 'sign-in rejects the old password after a password change');
  result = await loginLocal(APP, ' Admin ', ALT_TEST_ADMIN_PASSWORD);
  check(
    result.status === 200 && result.cookie.startsWith('contacts_session='),
    'sign-in accepts the changed password and normalizes the user name',
  );
  cookie = result.cookie;

  result = await api('/api/logout', { method: 'POST', body: {}, sendCookie: false, headers: { Origin: 'http://evil.example' } });
  check(result.status === 403, 'cross-origin sign-out request is rejected');

  result = await api('/api/session');
  check(result.status === 200 && result.data.authenticated === true && result.data.setup.google.configured === true, 'session reports signed in with Google configured');

  await cleanupLocalData();
  check((await contacts()).length === 0, 'check starts with an empty local contact list');
  result = await api('/api/session', { sendCookie: false });
  check(
    result.status === 200 &&
      result.data.authenticated === false &&
      result.data.setupConfigured === true &&
      result.data.setupSaved === false &&
      result.data.setup === undefined,
    'signed-out session reports Google setup readiness and hides setup details',
  );
  const seedResponse = await fetch(`${MOCK}/__mock/seed`, { method: 'POST' });
  if (!seedResponse.ok) throw new Error(`Mock seed returned ${seedResponse.status}.`);

  // --- Google settings -------------------------------------------------------
  result = await api('/api/settings/google');
  const publicSettings = result.data.settings || {};
  check(
    result.status === 200 &&
      typeof publicSettings.domain === 'string' &&
      typeof publicSettings.clientId === 'string' &&
      typeof publicSettings.hasClientSecret === 'boolean' &&
      typeof publicSettings.hasRefreshToken === 'boolean' &&
      !('client_secret' in publicSettings) &&
      !('refresh_token' in publicSettings) &&
      !('clientSecret' in publicSettings) &&
      !('refreshToken' in publicSettings) &&
      result.data.setup?.configured === true,
    'Google settings endpoint returns public fields only and setup status',
  );

  result = await api('/api/settings/google', {
    method: 'PUT',
    body: { domain: 'not a domain', client_id: '' },
  });
  check(
    result.status === 400 &&
      String(result.data.error || '').includes('Check the Google settings') &&
      Boolean(result.data.fields?.domain) &&
      Boolean(result.data.fields?.client_id),
    'saving invalid Google settings returns field errors',
  );

  const savedSettingsBody = {
    domain: 'saved.example.com',
    client_id: 'saved-client-id',
    client_secret: 'saved-client-secret',
    refresh_token: 'saved-refresh-token',
  };
  result = await api('/api/settings/google', { method: 'PUT', body: savedSettingsBody });
  check(
    result.status === 200 &&
      result.data.settings?.stored === true &&
      result.data.settings?.domain === 'saved.example.com' &&
      result.data.settings?.clientId === 'saved-client-id',
    'saving Google settings stores values that override .dev.vars',
  );

  const signedOutGet = await api('/api/settings/google', { sendCookie: false });
  const signedOutPut = await api('/api/settings/google', { method: 'PUT', body: savedSettingsBody, sendCookie: false });
  check(
    signedOutGet.status === 401 && signedOutPut.status === 401,
    'saved Google settings block signed-out read and change requests',
  );
  const evilPut = await api('/api/settings/google', { method: 'PUT', body: savedSettingsBody, headers: { Origin: 'http://evil.example' } });
  check(evilPut.status === 403, 'cross-origin Google settings writes are rejected');

  clearSavedGoogleSettings();
  result = await api('/api/settings/google');
  check(
    result.status === 200 &&
      result.data.settings?.stored === false &&
      result.data.settings?.domain === 'example.com' &&
      result.data.settings?.clientId === 'local-client',
    'removing the saved Google settings row returns the .dev.vars values',
  );

  // --- Scheduled sync setting ------------------------------------------------
  result = await api('/api/schedule');
  check(
    result.status === 200 && result.data.schedule.enabled === false && Array.isArray(result.data.schedule.runs) && result.data.schedule.runs.length <= 5,
    'scheduled sync starts off and includes recent runs',
  );

  result = await api('/api/schedule', { method: 'PUT', body: { enabled: 'yes' } });
  check(result.status === 400, 'schedule setting requires a boolean');

  result = await api('/api/schedule', { method: 'PUT', body: { enabled: true } });
  check(
    result.status === 200 && result.data.schedule.enabled === true && Array.isArray(result.data.schedule.runs),
    'scheduled sync can be turned on',
  );

  result = await api('/api/schedule', { method: 'PUT', body: { enabled: false } });
  check(result.status === 200 && result.data.schedule.enabled === false, 'scheduled sync can be turned off');

  // --- Import ---------------------------------------------------------------
  result = await api('/api/import', { method: 'POST', body: { page_url: 123 } });
  check(result.status === 400, 'import rejects a malformed page cursor');

  result = await api('/api/sync', { method: 'POST', body: { after_id: -1 } });
  check(result.status === 400, 'sync rejects a malformed after_id cursor');

  result = await api('/api/import', { method: 'POST' });
  check(result.status === 200, 'import request succeeds');
  const firstPage = result.data.summary;
  check(
    firstPage.total_from_google === 2 && firstPage.inserted === 2 && firstPage.has_more === true && typeof firstPage.next_page_url === 'string',
    'first import batch reads one feed page and returns the next page cursor',
  );
  result = await api('/api/import', { method: 'POST', body: { page_url: firstPage.next_page_url } });
  check(
    result.status === 200 && result.data.summary.has_more === false && result.data.summary.next_page_url === null,
    'second import batch finishes the feed',
  );
  const firstImport = mergeImportSummary(mergeImportSummary(emptyImportSummary(), firstPage), result.data.summary);
  check(
    firstImport.total_from_google === 3 && firstImport.inserted === 3 && firstImport.updated === 0 && firstImport.skipped === 0,
    'initial import stores all 3 Google contacts across 2 feed pages',
  );

  let rows = await contacts();
  check(rows.length === 3, 'SQLite has 3 contacts after import');
  check(rows.every((contact) => contact.active && contact.sync_state === 'synced' && contact.google_id), 'imported contacts are active and linked to Google');
  const maya = await byEmail('maya.chen@partner.example');
  const liam = await byEmail('liam.okafor@vendor.example');
  const fitz = await byEmail('fitzgerald@legacy.example');
  check(maya && maya.first_name === 'Maya' && maya.last_name === 'Chen' && maya.department === 'Partnerships', 'import maps first name, last name and department');
  check(fitz && fitz.first_name === 'Fitzgerald' && fitz.last_name === '', 'single-name Google contact imports with an empty last name');

  result = await importAll();
  check(
    result.data.summary.inserted === 0 && result.data.summary.updated === 0 && result.data.summary.unchanged === 3,
    'repeat import changes nothing',
  );

  // --- Inactive contact, then re-import marks it active ----------------------
  result = await api(`/api/contacts/${liam.id}/status`, { method: 'PATCH', body: { active: false } });
  check(result.status === 200 && result.data.contact.sync_state === 'pending_delete', 'marking a linked contact inactive queues removal from Google');

  result = await importAll();
  check(
    result.data.summary.updated === 1 && result.data.summary.unchanged === 2,
    're-import marks a previously inactive Google contact active again',
  );
  let liamAfterImport = await byEmail('liam.okafor@vendor.example');
  check(liamAfterImport.active === true && liamAfterImport.sync_state === 'synced', 'contact still in Google is active and synced again');

  result = await api(`/api/contacts/${liam.id}/status`, { method: 'PATCH', body: { active: false } });
  check(result.status === 200, 'mark Liam inactive again');

  // --- Local validation and creates -----------------------------------------
  result = await api('/api/contacts', {
    method: 'POST',
    body: { first_name: '', last_name: '', email: 'not-an-email', department: '', active: true },
  });
  check(result.status === 400 && Boolean(result.data.fields?.email) && Boolean(result.data.fields?.first_name), 'invalid local contact is rejected with field errors');

  result = await api('/api/contacts', {
    method: 'POST',
    body: { first_name: 'Alice', last_name: 'Doe', email: 'Alice.Doe@Acme.example', department: 'Operations', active: true },
  });
  check(result.status === 201 && result.data.contact.sync_state === 'pending_create' && result.data.contact.email === 'alice.doe@acme.example', 'adding an active contact stores a lower-case email and queues a Google create');
  const aliceId = result.data.contact.id;

  result = await api('/api/contacts', {
    method: 'POST',
    body: { first_name: 'Bob', last_name: 'Stone', email: 'bob.stone@local.example', department: '', active: false },
  });
  check(result.status === 201 && result.data.contact.sync_state === 'none' && result.data.contact.active === false, 'adding an inactive contact stays local only');
  const bobId = result.data.contact.id;

  result = await api('/api/contacts', {
    method: 'POST',
    body: { first_name: 'Alice', last_name: 'Copy', email: 'ALICE.DOE@acme.example', department: '', active: true },
  });
  check(result.status === 409, 'duplicate email is rejected regardless of case');

  // --- Edit an imported contact ---------------------------------------------
  result = await api(`/api/contacts/${maya.id}`, {
    method: 'PUT',
    body: {
      first_name: 'Maya',
      last_name: 'Chen-Ruiz',
      email: 'maya.chen-ruiz@partner.example',
      department: 'Strategic Partnerships',
      active: true,
    },
  });
  check(result.status === 200 && result.data.contact.sync_state === 'pending_update', 'editing an imported contact queues a Google update');

  rows = await contacts();
  const pendingBefore = rows.filter((contact) => ['pending_create', 'pending_update', 'pending_delete'].includes(contact.sync_state)).length;
  check(rows.length === 5 && pendingBefore === 3, 'five local contacts with three pending changes before sync');

  // --- Sync: create, update, delete ------------------------------------------
  result = await api('/api/sync', { method: 'POST' });
  check(result.status === 200, 'sync request succeeds');
  const sync = result.data.summary;
  check(
    sync.created === 1 && sync.updated === 1 && sync.deleted === 1 && sync.skipped === 2 && sync.failed === 0,
    'sync creates Alice, updates Maya, deletes Liam and skips unchanged/local inactive rows',
  );

  let google = (await mockState()).contacts;
  const googleEmails = google.map((contact) => contact.email).sort();
  check(
    JSON.stringify(googleEmails) === JSON.stringify(['alice.doe@acme.example', 'fitzgerald@legacy.example', 'maya.chen-ruiz@partner.example']),
    'Google now has Alice, Fitzgerald and the updated Maya; Liam is deleted',
  );
  const googleMaya = google.find((contact) => contact.email === 'maya.chen-ruiz@partner.example');
  check(Boolean(googleMaya), 'Maya email change updated the same Google contact');
  check(googleMaya && googleMaya.lastName === 'Chen-Ruiz' && googleMaya.department === 'Strategic Partnerships', 'Maya name and department were updated in Google');
  check(googleMaya && googleMaya.phone === '+1 555 0101' && googleMaya.note === 'Strategic partners lead', 'Maya phone number and notes are preserved on update');
  const googleAlice = google.find((contact) => contact.email === 'alice.doe@acme.example');
  check(googleAlice && googleAlice.firstName === 'Alice' && googleAlice.lastName === 'Doe' && googleAlice.department === 'Operations', 'Alice was created in Google with all fields');

  rows = await contacts();
  const alice = rows.find((contact) => contact.id === aliceId);
  const liamSynced = rows.find((contact) => contact.id === liam.id);
  const mayaSynced = rows.find((contact) => contact.id === maya.id);
  const fitzSynced = rows.find((contact) => contact.id === fitz.id);
  check(alice.sync_state === 'synced' && Boolean(alice.google_id), 'Alice is linked and synced after creation');
  check(mayaSynced.sync_state === 'synced', 'Maya is synced after update');
  check(liamSynced.sync_state === 'none' && liamSynced.active === false && !liamSynced.google_id, 'Liam inactive local record stays in SQLite with no Google link');
  check(fitzSynced.sync_state === 'synced', 'Fitzgerald unchanged and synced');

  result = await api('/api/sync', { method: 'POST' });
  check(
    result.data.summary.created === 0 && result.data.summary.updated === 0 && result.data.summary.deleted === 0 && result.data.summary.skipped === 5 && result.data.summary.failed === 0,
    'second sync has nothing to do',
  );

  // --- Inactive sync then local delete ---------------------------------------
  result = await api(`/api/contacts/${aliceId}`, { method: 'DELETE' });
  check(result.status === 409, 'linked contact cannot be deleted locally before Google removal');

  result = await api(`/api/contacts/${aliceId}/status`, { method: 'PATCH', body: { active: false } });
  check(result.data.contact.sync_state === 'pending_delete', 'marking Alice inactive queues removal');
  result = await api('/api/sync', { method: 'POST' });
  check(result.data.summary.deleted === 1 && result.data.summary.failed === 0 && result.data.summary.skipped === 4, 'sync deletes Alice from Google');
  google = (await mockState()).contacts;
  check(google.length === 2 && !google.some((contact) => contact.email === 'alice.doe@acme.example'), 'Google no longer has Alice');

  result = await api(`/api/contacts/${aliceId}`, { method: 'DELETE' });
  check(result.status === 200, 'inactive unlinked local record can be deleted');
  result = await api(`/api/contacts/${bobId}`, { method: 'DELETE' });
  check(result.status === 200, 'local-only record can be deleted');
  rows = await contacts();
  check(rows.length === 3, 'SQLite has 3 contacts after local cleanup');

  // --- Delete in Google first: missing contact is treated as deleted ---------
  await fetch(`${MOCK}/m8/feeds/contacts/example.com/full/${fitz.id}/1`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer mock-token' },
  });
  await api(`/api/contacts/${fitz.id}/status`, { method: 'PATCH', body: { active: false } });
  result = await api('/api/sync', { method: 'POST' });
  check(result.data.summary.deleted === 1 && result.data.summary.failed === 0, 'sync treats an already-deleted Google contact as removed');

  // --- Update a contact that was removed in Google: it is added again --------
  result = await api('/api/contacts', {
    method: 'POST',
    body: { first_name: 'Charlie', last_name: 'Ng', email: 'charlie.ng@partner.example', department: 'Support', active: true },
  });
  const charlieId = result.data.contact.id;
  result = await api('/api/sync', { method: 'POST' });
  check(result.data.summary.created === 1, 'Charlie is created in Google');
  google = (await mockState()).contacts;
  const googleCharlie = google.find((contact) => contact.email === 'charlie.ng@partner.example');
  check(Boolean(googleCharlie), 'mock Google contains Charlie');

  await fetch(`${MOCK}/m8/feeds/contacts/example.com/full/${googleCharlie.id}/${googleCharlie.version}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer mock-token' },
  });
  await api(`/api/contacts/${charlieId}`, {
    method: 'PUT',
    body: { first_name: 'Charlie', last_name: 'Ng', email: 'charlie.ng@partner.example', department: 'Customer Support', active: true },
  });
  result = await api('/api/sync', { method: 'POST' });
  check(result.data.summary.created === 1 && result.data.summary.updated === 0 && result.data.summary.failed === 0, 'updating a contact missing in Google adds it again');
  google = (await mockState()).contacts;
  const googleCharlieAgain = google.find((contact) => contact.email === 'charlie.ng@partner.example');
  check(googleCharlieAgain && googleCharlieAgain.department === 'Customer Support' && googleCharlieAgain.id !== googleCharlie.id, 'recreated Charlie has the new department and a new Google id');

  // --- Delete with a stale edit link: reload the entry and retry --------------
  const touch = await fetch(`${MOCK}/__mock/touch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: googleCharlieAgain.id }),
  });
  check(touch.status === 200, 'mock contact version changes as if edited in Google');
  await api(`/api/contacts/${charlieId}/status`, { method: 'PATCH', body: { active: false } });
  result = await api('/api/sync', { method: 'POST' });
  check(result.data.summary.deleted === 1 && result.data.summary.failed === 0, 'sync deletes a contact even when its stored edit link is stale');
  google = (await mockState()).contacts;
  check(!google.some((contact) => contact.email === 'charlie.ng@partner.example'), 'stale-link delete removes Charlie from Google');
  const charlieAfterDelete = (await contacts()).find((contact) => contact.id === charlieId);
  check(Boolean(charlieAfterDelete) && charlieAfterDelete.active === false && charlieAfterDelete.sync_state === 'none', 'stale-link delete clears the Google link');
  result = await api(`/api/contacts/${charlieId}`, { method: 'DELETE' });
  check(result.status === 200, 'Charlie local record can be deleted after Google removal');

  // --- Batched sync: 12 pending contacts cross the 10-contact batch limit ---
  const batchIds = [];
  for (let index = 1; index <= 12; index += 1) {
    const created = await api('/api/contacts', {
      method: 'POST',
      body: {
        first_name: 'Batch',
        last_name: `Contact ${String(index).padStart(2, '0')}`,
        email: `batch${String(index).padStart(2, '0')}@batch.example`,
        department: 'Batch Test',
        active: true,
      },
    });
    if (created.status !== 201) throw new Error(`Could not create batch contact ${index}: ${created.status}`);
    batchIds.push(created.data.contact.id);
  }

  result = await api('/api/sync', { method: 'POST' });
  const syncBatchOne = result.data.summary;
  check(
    result.status === 200 && syncBatchOne.created === 10 && syncBatchOne.has_more === true && Number.isSafeInteger(syncBatchOne.next_after_id) && syncBatchOne.remaining === 2,
    'sync batch stops at 10 contacts and returns a cursor',
  );
  result = await api('/api/sync', { method: 'POST', body: { after_id: syncBatchOne.next_after_id } });
  const syncBatchTwo = result.data.summary;
  check(
    result.status === 200 && syncBatchTwo.created === 2 && syncBatchTwo.has_more === false && syncBatchTwo.next_after_id === null && syncBatchTwo.remaining === 0,
    'second sync batch finishes the remaining contacts',
  );
  google = (await mockState()).contacts;
  check(google.filter((contact) => contact.email.endsWith('@batch.example')).length === 12, 'all 12 batch contacts are in Google');

  for (const id of batchIds) {
    const statusResult = await api(`/api/contacts/${id}/status`, { method: 'PATCH', body: { active: false } });
    if (statusResult.status !== 200) throw new Error(`Could not mark batch contact ${id} inactive.`);
  }
  result = await syncAll();
  check(result.status === 200 && result.data.summary.deleted === 12 && result.data.summary.failed === 0, 'batched sync deletes all 12 batch contacts from Google');
  google = (await mockState()).contacts;
  check(!google.some((contact) => contact.email.endsWith('@batch.example')), 'Google no longer has the batch contacts');
  for (const id of batchIds) {
    const deleted = await api(`/api/contacts/${id}`, { method: 'DELETE' });
    if (deleted.status !== 200) throw new Error(`Could not delete batch contact ${id}: ${deleted.status}`);
  }
  check((await contacts()).length === 3, 'batch test contacts are removed after the check');

  // --- CSV export and import ------------------------------------------------
  const initialExport = await csvExport();
  check(
    initialExport.status === 200 &&
      /text\/csv/i.test(initialExport.headers.get('content-type') || '') &&
      /attachment; filename="shared-contacts-\d{4}-\d{2}-\d{2}\.csv"/.test(initialExport.headers.get('content-disposition') || ''),
    'CSV export returns a dated CSV attachment',
  );
  check(
    initialExport.text.startsWith('first_name,last_name,email,department,active\r\n') &&
      initialExport.text.includes('Maya,Chen-Ruiz,maya.chen-ruiz@partner.example,Strategic Partnerships,true') &&
      initialExport.text.includes('Liam,Okafor,liam.okafor@vendor.example,Finance,false') &&
      initialExport.text.includes('Fitzgerald,,fitzgerald@legacy.example,Archives,false'),
    'CSV export includes the current SQLite values and status',
  );

  const csvImportText = [
    'E-mail,First Name,Last Name,Dept,Status',
    'csv.one@example.com,Csv,One,Sales,active',
    'CSV.TWO@example.com,Csv,Two,,inactive',
    'csv.one@example.com,Csv,Duplicate,Sales,active',
    'maya.chen-ruiz@partner.example,Maya,Duplicate,Other,active',
    'not-an-email,Bad,Row,,active',
    'noname@example.com,,,Ops,active',
    'csv.bad@example.com,Bad,Status,,maybe',
    ',,,',
  ].join('\r\n');
  result = await api('/api/csv/import', { method: 'POST', rawBody: csvImportText });
  check(
    result.status === 200 && result.data.summary.total_rows === 7 && result.data.summary.inserted === 2 && result.data.summary.skipped === 5,
    'CSV import adds new valid rows and skips duplicate, existing and invalid rows',
  );
  const skippedByRow = new Map((result.data.summary.skipped_rows || []).map((item) => [item.row, item.reason]));
  check(
    String(skippedByRow.get(4) || '').includes('more than once') &&
      String(skippedByRow.get(5) || '').includes('already exists') &&
      String(skippedByRow.get(6) || '').includes('valid email') &&
      String(skippedByRow.get(8) || '').includes('active or inactive'),
    'CSV import reports a reason for each skipped row',
  );
  rows = await contacts();
  const csvOne = rows.find((contact) => contact.email === 'csv.one@example.com');
  const csvTwo = rows.find((contact) => contact.email === 'csv.two@example.com');
  check(
    csvOne && csvOne.active === true && csvOne.sync_state === 'pending_create' && !csvOne.google_id &&
      csvTwo && csvTwo.active === false && csvTwo.sync_state === 'none' && csvTwo.google_id === null,
    'CSV contacts are stored as unlinked local rows with the right status',
  );

  result = await api('/api/csv/import', { method: 'POST', rawBody: csvImportText });
  check(result.status === 200 && result.data.summary.inserted === 0 && result.data.summary.skipped === 7, 're-importing the same CSV adds nothing');

  const afterImportExport = await csvExport();
  check(
    afterImportExport.status === 200 &&
      afterImportExport.text.includes('Csv,One,csv.one@example.com,Sales,true') &&
      afterImportExport.text.includes('Csv,Two,csv.two@example.com,,false'),
    'CSV export after import includes the new contacts',
  );

  result = await api('/api/csv/import', { method: 'POST', rawBody: 'first_name,last_name\nAda,Lovelace\n' });
  check(result.status === 400 && String(result.data.error || '').includes('needs an email column'), 'CSV import rejects a file without an email column');

  for (const contact of [csvOne, csvTwo]) {
    result = await api(`/api/contacts/${contact.id}`, { method: 'DELETE' });
    if (result.status !== 200) throw new Error(`Could not clean CSV contact ${contact.email}: ${result.status}`);
  }
  check((await contacts()).length === 3, 'CSV test contacts are removed after the check');

  // --- Log out invalidates the session ---------------------------------------
  result = await api('/api/logout', { method: 'POST' });
  check(result.status === 200, 'sign out succeeds');
  result = await api('/api/contacts');
  check(result.status === 401, 'old session cannot read contacts after sign out');

  restoreSavedGoogleSettings(savedSettingsBackup);
  savedSettingsBackup = null;
  restoreSavedAdminAccount(savedAdminBackup);
  savedAdminBackup = null;
  clearLoginAttempts();
  console.log(`\n${passed} checks passed, ${failures.length} failed.`);
  if (failures.length > 0) {
    console.error('Failed checks:\n - ' + failures.join('\n - '));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  restoreSavedGoogleSettings(savedSettingsBackup);
  restoreSavedAdminAccount(savedAdminBackup);
  clearLoginAttempts();
  console.error('E2E check crashed:', error);
  process.exitCode = 1;
});
