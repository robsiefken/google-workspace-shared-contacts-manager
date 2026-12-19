// Browser smoke test against the local server and dev/mock-google.mjs.
// Start both first:
//   npm run mock:google
//   npm run dev
// Then run: npm run smoke
//
// It uses Playwright with an installed Chrome or Edge. Set SMOKE_BROWSER_PATH to
// choose a browser executable, or SMOKE_HEADED=1 to watch the run.

import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { ALT_TEST_ADMIN_PASSWORD, DEFAULT_ADMIN_PASSWORD, DEFAULT_ADMIN_USERNAME, localAdminLogin, TEST_ADMIN_PASSWORD } from './local-admin.mjs';
import { resetAdminAccountToDefault, restoreSavedAdminAccount, takeSavedAdminAccount } from './saved-admin-account.mjs';
import { clearSavedGoogleSettings, restoreSavedGoogleSettings, takeSavedGoogleSettings } from './saved-google-settings.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP = process.env.APP_URL || 'http://127.0.0.1:8787';
const MOCK = process.env.MOCK_GOOGLE_URL || 'http://127.0.0.1:8788';
const HEADLESS = process.env.SMOKE_HEADED !== '1';

let passed = 0;
const failures = [];
let cleanupCookie = '';
let savedSettingsBackup = null;
let savedAdminBackup = null;

function check(condition, message) {
  if (condition) {
    passed += 1;
    console.log(`ok - ${message}`);
  } else {
    failures.push(message);
    console.error(`FAIL - ${message}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function trackPageErrors(page, ignoreConsole = () => false) {
  const consoleErrors = [];
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !ignoreConsole(message)) consoleErrors.push(message.text());
  });
  return { consoleErrors, pageErrors };
}

async function tabCounts(page) {
  return {
    all: (await page.locator('#tab-all-count').innerText()).trim(),
    active: (await page.locator('#tab-active-count').innerText()).trim(),
    inactive: (await page.locator('#tab-inactive-count').innerText()).trim(),
  };
}

async function waitFor(predicate, label, timeoutMs = 10000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await predicate();
      if (last) return true;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}. Last result: ${String(last).slice(0, 200)}`);
}

async function api(path, { method = 'GET', body, sendCookie = true } = {}) {
  const headers = {};
  if (sendCookie && cleanupCookie) headers.Cookie = cleanupCookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${APP}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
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

async function contacts() {
  const result = await api('/api/contacts');
  if (result.status !== 200) throw new Error(`GET /api/contacts returned ${result.status}: ${result.data.error || ''}`);
  return result.data.contacts || [];
}

async function syncAll() {
  let afterId = 0;
  for (let batch = 0; batch < 1000; batch += 1) {
    const result = await api('/api/sync', { method: 'POST', body: afterId > 0 ? { after_id: afterId } : undefined });
    if (result.status !== 200) throw new Error(`Sync returned ${result.status}: ${result.data.error || ''}`);
    const summary = result.data.summary || {};
    if (!summary.has_more) return;
    const nextAfter = Number(summary.next_after_id);
    if (!Number.isSafeInteger(nextAfter) || nextAfter <= afterId) throw new Error('Sync returned an invalid next_after_id.');
    afterId = nextAfter;
  }
  throw new Error('Sync did not finish after 1000 batches.');
}

/** Reset local SQLite contacts and the mock through the public API. */
async function browserLocalLogin(page, { username = DEFAULT_ADMIN_USERNAME, password = DEFAULT_ADMIN_PASSWORD, newPassword = TEST_ADMIN_PASSWORD } = {}) {
  await page.locator('#local-login-form').waitFor({ state: 'visible' });
  await page.locator('#login-username').fill(username);
  await page.locator('#login-password').fill(password);
  await page.locator('#local-login-btn').click();
  await waitFor(
    async () => !(await page.locator('#change-password-dialog').isHidden()) || !(await page.locator('#app').isHidden()),
    'local sign-in result',
  );
  if (!(await page.locator('#change-password-dialog').isHidden())) {
    await page.locator('#change-password-new').fill(newPassword);
    await page.locator('#change-password-confirm').fill(newPassword);
    await page.locator('#change-password-save-btn').click();
  }
  await page.locator('#app').waitFor({ state: 'visible' });
}

async function cleanupData() {
  let login;
  try {
    login = await localAdminLogin(APP);
  } catch (error) {
    throw new Error(`Could not reach the app or sign in at ${APP}. Start the mock and the local server first. (${error instanceof Error ? error.message : String(error)})`);
  }
  cleanupCookie = login.cookie;

  const schedule = await api('/api/schedule', { method: 'PUT', body: { enabled: false } });
  if (schedule.status !== 200) throw new Error(`Could not turn off scheduled sync: ${schedule.status}`);

  const rows = await contacts();
  for (const contact of rows) {
    if (contact.active || contact.google_id) {
      const result = await api(`/api/contacts/${contact.id}/status`, { method: 'PATCH', body: { active: false } });
      if (result.status !== 200) throw new Error(`Could not mark ${contact.email} inactive: ${result.status}`);
    }
  }
  if (rows.length > 0) await syncAll();

  for (const contact of await contacts()) {
    const result = await api(`/api/contacts/${contact.id}`, { method: 'DELETE' });
    if (result.status !== 200) throw new Error(`Could not delete ${contact.email} during cleanup: ${result.status}`);
  }

  clearSavedGoogleSettings();
  const reset = await fetch(`${MOCK}/__mock/reset`, { method: 'POST', signal: AbortSignal.timeout(15000) });
  if (!reset.ok) throw new Error(`Mock reset returned ${reset.status}. Check MOCK_GOOGLE_URL (${MOCK}).`);
  return (await contacts()).length === 0;
}

async function getFreePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startMissingGoogleServer(extraEnv = {}) {
  const port = await getFreePort();
  const dbPath = join(tmpdir(), `shared-contacts-missing-google-${process.pid}-${Date.now()}.sqlite`);
  const url = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(process.execPath, ['--import', 'tsx', join(ROOT, 'src', 'server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      APP_PORT: String(port),
      DATABASE_PATH: dbPath,
      GOOGLE_REFRESH_TOKEN: '',
      GOOGLE_SERVICE_ACCOUNT_EMAIL: '',
      GOOGLE_PRIVATE_KEY: '',
      GOOGLE_ADMIN_EMAIL: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    logs += chunk;
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk;
  });
  const cleanup = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await Promise.race([exited, sleep(1500)]);
    }
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        rmSync(`${dbPath}${suffix}`, { force: true });
      } catch {
        // Windows can keep the file briefly after the server exits.
      }
    }
  };
  try {
    await waitFor(async () => {
      try {
        const response = await fetch(`${url}/api/session`, { signal: AbortSignal.timeout(2000) });
        return response.ok;
      } catch {
        return false;
      }
    }, 'missing-Google server', 15000);
  } catch (error) {
    await cleanup();
    throw new Error(`Could not start the missing-Google server: ${error instanceof Error ? error.message : String(error)}. ${logs.slice(-300)}`);
  }
  return { url, cleanup };
}

async function checkMissingGoogleSwitch(browser) {
  const { url, cleanup } = await startMissingGoogleServer();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const { consoleErrors, pageErrors } = trackPageErrors(page, (message) => {
      const location = message.location();
      return location.url.endsWith('/api/settings/google') && message.text().includes('status of 400');
    });

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('#auth-view').waitFor({ state: 'visible' });
    check(
      await page.locator('#auth-google-settings-btn').isHidden(),
      'login screen hides Google setup when Google is configured',
    );
    await browserLocalLogin(page);
    await page.locator('#app').waitFor({ state: 'visible' });
    await waitFor(async () => await page.locator('#schedule-toggle').isDisabled(), 'disabled switch without Google');

    check(await page.locator('#schedule-toggle').isDisabled(), 'switch is disabled when Google settings are missing');
    check(!(await page.locator('#schedule-toggle').isChecked()), 'switch stays off when Google settings are missing');
    check((await page.locator('#schedule-toggle-label').innerText()).trim() === 'Off', 'switch label shows Off when Google settings are missing');
    check(
      (await page.locator('#schedule-description').innerText()).includes('Connect Google first'),
      'switch description asks to connect Google first',
    );

    const enabled = await page.evaluate(async () => {
      const response = await fetch('/api/schedule', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      return { status: response.status, data: await response.json() };
    });
    check(enabled.status === 200 && enabled.data.schedule.enabled === true, 'an enabled schedule can exist without Google settings');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#app').waitFor({ state: 'visible' });
    await waitFor(async () => await page.locator('#schedule-toggle').isChecked(), 'enabled switch without Google');
    check(
      !(await page.locator('#schedule-toggle').isDisabled()) && (await page.locator('#schedule-toggle').isChecked()),
      'an enabled switch stays usable when Google settings are missing',
    );

    const putResponse = page.waitForResponse(
      (response) => response.url() === `${url}/api/schedule` && response.request().method() === 'PUT',
    );
    await page.locator('label.switch[for="schedule-toggle"]').click();
    const response = await putResponse;
    await waitFor(
      async () => !(await page.locator('#schedule-toggle').isChecked()) && (await page.locator('#schedule-toggle').isDisabled()),
      'switch off and disabled after click',
    );
    check(
      response.status() === 200 && !(await page.locator('#schedule-toggle').isChecked()) && (await page.locator('#schedule-toggle').isDisabled()),
      'an enabled schedule can be turned off when Google settings are missing',
    );
    const after = await page.evaluate(async () => (await fetch('/api/schedule')).json());
    check(after.schedule.enabled === false, 'the turned-off schedule is saved as off');

    // --- Google setup dialog and saved settings -------------------------------
    await page.locator('#google-settings-btn').click();
    await page.locator('#google-settings-dialog').waitFor({ state: 'visible' });
    await waitFor(async () => (await page.locator('#google-domain').inputValue()) === 'example.com', 'Google settings dialog loads');
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(150);
    const dialogLayout = await page.evaluate(() => {
      const dialog = document.getElementById('google-settings-dialog');
      const rect = dialog.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        innerW: window.innerWidth,
        scrollW: document.documentElement.scrollWidth,
        dialogOverflow: dialog.scrollWidth > dialog.clientWidth,
      };
    });
    check(
      dialogLayout.left >= 0 && dialogLayout.right <= dialogLayout.innerW && dialogLayout.scrollW <= dialogLayout.innerW && !dialogLayout.dialogOverflow,
      'Google settings dialog fits at 390 px without sideways scroll',
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    const guideText = await page.locator('.setup-guide').innerText();
    check(
      guideText.includes('In Google Cloud Console') &&
        guideText.includes('In this app') &&
        guideText.includes('Contacts API') &&
        guideText.includes('Save settings'),
      'Google setup dialog shows Google and app instructions',
    );
    check(
      (await page.locator('#google-client-id').inputValue()) === 'local-client' &&
        (await page.locator('#google-client-secret').inputValue()) === '' &&
        (await page.locator('#google-client-secret').getAttribute('placeholder')).includes('Saved') &&
        !(await page.locator('#google-client-secret-hint').isHidden()) &&
        (await page.locator('#google-client-secret').getAttribute('aria-required')) === 'false' &&
        (await page.locator('#google-refresh-token').getAttribute('aria-required')) === 'true' &&
        (await page.locator('#google-refresh-token-hint').isHidden()),
      'Google setup dialog prefills non-secret fields and masks the saved env secret',
    );

    await page.locator('#google-domain').fill('not a domain');
    const invalidSaveResponse = page.waitForResponse(
      (response) => response.url() === `${url}/api/settings/google` && response.request().method() === 'PUT',
    );
    await page.locator('#google-settings-save-btn').click();
    const invalidSaved = await invalidSaveResponse;
    check(
      invalidSaved.status() === 400 &&
        (await page.locator('[data-google-error-for="domain"]').innerText()).trim() === 'Use a domain name such as example.com.' &&
        (await page.locator('#google-domain').getAttribute('aria-invalid')) === 'true' &&
        (await page.evaluate(() => document.activeElement?.id)) === 'google-domain' &&
        (await page.locator('#google-settings-error').innerText()).includes('Check the Google settings') &&
        (await page.locator('#google-settings-dialog').isVisible()),
      'invalid Google settings show the field error, mark the field invalid and focus it',
    );

    await page.locator('#google-domain').fill('example.com');
    await page.locator('#google-client-id').fill('saved-client-id');
    // Leave the client secret blank: it must keep the value from .dev.vars.
    await page.locator('#google-client-secret').fill('');
    await page.locator('#google-refresh-token').fill('saved-refresh-token');
    const saveResponse = page.waitForResponse(
      (response) => response.url() === `${url}/api/settings/google` && response.request().method() === 'PUT',
    );
    await page.locator('#google-settings-save-btn').click();
    const saved = await saveResponse;
    await page.locator('#google-settings-dialog').waitFor({ state: 'hidden' });
    const savedData = await saved.json();
    check(
      saved.status() === 200 &&
        (await page.locator('#setup-banner').isHidden()) &&
        (await page.locator('#domain-pill-text').innerText()).trim() === 'example.com' &&
        !(await page.locator('#schedule-toggle').isDisabled()),
      'saving Google settings connects Google and updates the page',
    );
    check(
      savedData.settings?.hasClientSecret === true &&
        savedData.settings?.hasRefreshToken === true &&
        !('client_secret' in (savedData.settings || {})) &&
        !('refresh_token' in (savedData.settings || {})) &&
        savedData.setup?.configured === true,
      'saved Google settings response hides secrets and reports connected',
    );

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#app').waitFor({ state: 'visible' });
    await waitFor(
      async () => (await page.locator('#domain-pill-text').innerText()).trim() === 'example.com' && (await page.locator('#setup-banner').isHidden()),
      'saved Google settings after reload',
    );
    check(
      (await page.locator('#setup-banner').isHidden()) && (await page.locator('#domain-pill-text').innerText()).trim() === 'example.com',
      'saved Google settings persist after reload',
    );

    await page.locator('#google-settings-btn').click();
    await page.locator('#google-settings-dialog').waitFor({ state: 'visible' });
    await waitFor(async () => (await page.locator('#google-client-id').inputValue()) === 'saved-client-id', 'saved Google settings dialog loads');
    check(
      (await page.locator('#google-client-id').inputValue()) === 'saved-client-id' &&
        (await page.locator('#google-client-secret').inputValue()) === '' &&
        (await page.locator('#google-client-secret').getAttribute('placeholder')).includes('Saved') &&
        (await page.locator('#google-refresh-token').getAttribute('placeholder')).includes('Saved') &&
        !(await page.locator('#google-client-secret-hint').isHidden()),
      'saved Google settings load without secret values',
    );
    await page.locator('#google-settings-dialog [data-close-dialog]').first().click();
    await page.locator('#google-settings-dialog').waitFor({ state: 'hidden' });

    await sleep(200);
    check(consoleErrors.length === 0, `missing-Google page console has no errors${consoleErrors.length ? `: ${consoleErrors[0]}` : ''}`);
    check(pageErrors.length === 0, `missing-Google page has no uncaught errors${pageErrors.length ? `: ${pageErrors[0]}` : ''}`);
    await context.close();
  } finally {
    await cleanup();
  }
}

async function checkLoginSetup(browser) {
  const { url, cleanup } = await startMissingGoogleServer({
    GOOGLE_DOMAIN: '',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const { consoleErrors, pageErrors } = trackPageErrors(page);

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('#auth-view').waitFor({ state: 'visible' });
    await waitFor(async () => !(await page.locator('#auth-google-settings-btn').isHidden()), 'login Google setup button');
    check(
      !(await page.locator('#auth-google-settings-btn').isHidden()) &&
        (await page.locator('#local-login-form').isVisible()),
      'login screen shows local sign-in and Google setup when Google is not configured',
    );
    const before = await page.evaluate(async () => (await fetch('/api/session')).json());
    check(
      before.authenticated === false && before.setupConfigured === false && before.setupSaved === false && before.setup === undefined,
      'signed-out session reports no saved setup and hides setup details',
    );

    await page.locator('#auth-google-settings-btn').click();
    await page.locator('#google-settings-dialog').waitFor({ state: 'visible' });
    await waitFor(
      async () => !(await page.locator('#google-settings-save-btn').isDisabled()) && (await page.locator('#google-domain').inputValue()) === '',
      'login setup dialog loads',
    );
    await page.locator('#google-domain').fill('example.com');
    await page.locator('#google-client-id').fill('local-client');
    await page.locator('#google-client-secret').fill('local-secret');
    await page.locator('#google-refresh-token').fill('saved-refresh-token');
    const saveResponse = page.waitForResponse(
      (response) => response.url() === `${url}/api/settings/google` && response.request().method() === 'PUT',
    );
    await page.locator('#google-settings-save-btn').click();
    const saved = await saveResponse;
    const savedData = await saved.json();
    try {
      await page.locator('#google-settings-dialog').waitFor({ state: 'hidden' });
    } catch {
      const formError = await page.locator('#google-settings-error').innerText().catch(() => '');
      throw new Error(`Login setup save returned ${saved.status()} and left the dialog open. Error: ${formError}. Data: ${JSON.stringify(savedData)}`);
    }
    check(
      saved.status() === 200 && savedData.setup?.configured === true && savedData.settings?.stored === true,
      'login setup saves Google configuration without a session',
    );
    await waitFor(async () => await page.locator('#auth-google-settings-btn').isHidden(), 'login setup button hidden after save');
    check(
      (await page.locator('#auth-google-settings-btn').isHidden()) && (await page.locator('#local-login-form').isVisible()),
      'login screen hides Google setup and keeps local sign-in after saving configuration',
    );

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#auth-view').waitFor({ state: 'visible' });
    const afterReload = await page.evaluate(async () => (await fetch('/api/session')).json());
    check(
      afterReload.setupConfigured === true &&
        afterReload.setupSaved === true &&
        (await page.locator('#auth-google-settings-btn').isHidden()),
      'saved Google configuration hides the login setup button after reload',
    );
    const settingsAfterSave = await fetch(`${url}/api/settings/google`);
    check(settingsAfterSave.status === 401, 'saved configuration requires sign-in for the Google settings API');

    await browserLocalLogin(page);
    await page.locator('#app').waitFor({ state: 'visible' });
    await waitFor(async () => (await page.locator('#domain-pill-text').innerText()).trim() === 'example.com', 'app domain after login');
    check(
      !(await page.locator('#google-settings-btn').isHidden()) &&
        (await page.locator('#google-settings-btn').innerText()).trim() === 'Google Settings',
      'logged-in top bar shows the Google Settings button',
    );
    await page.locator('#google-settings-btn').click();
    await page.locator('#google-settings-dialog').waitFor({ state: 'visible' });
    await waitFor(async () => (await page.locator('#google-client-id').inputValue()) === 'local-client', 'logged-in settings dialog loads');
    check(
      (await page.locator('#google-domain').inputValue()) === 'example.com' &&
        (await page.locator('#google-client-id').inputValue()) === 'local-client',
      'logged-in Google Settings dialog shows the saved configuration for changes',
    );
    await page.locator('#google-settings-dialog [data-close-dialog]').first().click();
    await page.locator('#google-settings-dialog').waitFor({ state: 'hidden' });

    await sleep(200);
    check(consoleErrors.length === 0, `login setup page console has no errors${consoleErrors.length ? `: ${consoleErrors[0]}` : ''}`);
    check(pageErrors.length === 0, `login setup page has no uncaught errors${pageErrors.length ? `: ${pageErrors[0]}` : ''}`);
    await context.close();
  } finally {
    await cleanup();
  }
}

async function launchBrowser() {
  const candidates = [];
  if (process.env.SMOKE_BROWSER_PATH) candidates.push({ executablePath: process.env.SMOKE_BROWSER_PATH });
  candidates.push({ channel: 'chrome' }, { channel: 'msedge' }, {});
  let lastError;
  for (const options of candidates) {
    try {
      return await chromium.launch({ headless: HEADLESS, ...options });
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `Could not start Chrome or Edge. Install Chrome or Edge, or set SMOKE_BROWSER_PATH to a browser executable. (${lastError instanceof Error ? lastError.message : String(lastError)})`,
  );
}

async function main() {
  let browser = null;
  savedSettingsBackup = takeSavedGoogleSettings();
  savedAdminBackup = takeSavedAdminAccount();
  resetAdminAccountToDefault();
  try {
    check(await cleanupData(), 'check starts with an empty local contact list and mock');
    resetAdminAccountToDefault();
    const seedResponse = await fetch(`${MOCK}/__mock/seed`, { method: 'POST', signal: AbortSignal.timeout(15000) });
    if (!seedResponse.ok) throw new Error(`Mock seed returned ${seedResponse.status}.`);
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);

    const { consoleErrors, pageErrors } = trackPageErrors(page, (message) => {
      const location = message.location();
      return (
        (location.url.endsWith('/api/auth/local/login') && message.text().includes('status of 401')) ||
        (location.url.endsWith('/api/auth/local/change-password') && message.text().includes('status of 400'))
      );
    });
    let importRequests = 0;
    page.on('request', (request) => {
      try {
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/import') importRequests += 1;
      } catch {
        // Ignore requests with a non-standard URL.
      }
    });

    // --- Local account sign in and required first-login password change --------
    await page.goto(APP, { waitUntil: 'domcontentloaded' });
    await page.locator('#auth-view').waitFor({ state: 'visible' });
    check((await page.title()) === 'Google Workspace Shared Contacts Manager', 'page title matches the product name');
    check(
      (await page.locator('#local-login-form').isVisible()) &&
        (await page.locator('#login-username').inputValue()) === 'admin' &&
        (await page.locator('#login-password').inputValue()) === '',
      'sign-in page shows the local account form with the default user name admin',
    );

    await page.locator('#login-password').fill('wrong-password');
    await page.locator('#local-login-btn').click();
    await waitFor(async () => !(await page.locator('#login-error').isHidden()), 'wrong local password error');
    check(
      (await page.locator('#login-error').innerText()).includes('User name or password is incorrect') &&
        (await page.locator('#app').isHidden()) &&
        (await page.locator('#change-password-dialog').isHidden()),
      'wrong local password stays on the sign-in page with an error',
    );

    await page.locator('#login-password').fill('password');
    await page.locator('#local-login-btn').click();
    await page.locator('#change-password-dialog').waitFor({ state: 'visible' });
    check(
      (await page.locator('#app').isHidden()) &&
        (await page.locator('#change-password-title').innerText()).trim() === 'Change your password' &&
        (await page.locator('#change-password-current-field').isHidden()) &&
        (await page.locator('#change-password-cancel-btn').isHidden()) &&
        (await page.evaluate(() => document.activeElement?.id)) === 'change-password-new',
      'first local sign-in with admin and password requires a new password before the app opens',
    );

    await page.locator('#change-password-new').fill('short');
    await page.locator('#change-password-confirm').fill('short');
    await page.locator('#change-password-save-btn').click();
    await waitFor(async () => !(await page.locator('#change-password-error').isHidden()), 'short password error');
    check(
      (await page.locator('#change-password-new-error').innerText()).includes('at least 8') &&
        (await page.locator('#change-password-dialog').isVisible()) &&
        (await page.locator('#app').isHidden()),
      'first-login password change rejects a short password and keeps the dialog open',
    );

    await page.locator('#change-password-new').fill(TEST_ADMIN_PASSWORD);
    await page.locator('#change-password-confirm').fill(TEST_ADMIN_PASSWORD);
    await page.locator('#change-password-save-btn').click();
    await page.locator('#app').waitFor({ state: 'visible' });
    check(
      (await page.locator('#auth-view').isHidden()) && (await page.locator('#change-password-dialog').isHidden()),
      'local sign-in with a changed password opens the dashboard',
    );
    check((await page.locator('#domain-pill-text').innerText()).trim() === 'example.com', 'dashboard shows the Google domain');

    // --- Signed-in password change with current-password confirmation ----------
    await page.locator('#change-password-btn').click();
    await page.locator('#change-password-dialog').waitFor({ state: 'visible' });
    check(
      (await page.locator('#change-password-title').innerText()).trim() === 'Change your password' &&
        !(await page.locator('#change-password-current-field').isHidden()) &&
        !(await page.locator('#change-password-cancel-btn').isHidden()) &&
        (await page.locator('#change-password-note').innerText()).includes('current password') &&
        (await page.evaluate(() => document.activeElement?.id)) === 'change-password-current',
      'signed-in admin can open the change password dialog with current-password confirmation',
    );
    await page.locator('#change-password-current').fill('draft-current-password');
    await page.locator('#change-password-new').fill('draft-new-password');
    await page.locator('#change-password-confirm').fill('draft-new-password');
    await page.locator('#change-password-cancel-btn').click();
    await page.locator('#change-password-dialog').waitFor({ state: 'hidden' });
    check(
      (await page.locator('#app').isVisible()) &&
        (await page.locator('#change-password-current').inputValue()) === '' &&
        (await page.locator('#change-password-new').inputValue()) === '',
      'signed-in admin can cancel the change password dialog and fields are cleared',
    );
    await page.locator('#change-password-btn').click();
    await page.locator('#change-password-dialog').waitFor({ state: 'visible' });
    await page.locator('#change-password-current').fill('wrong-current-password');
    await page.locator('#change-password-new').fill(ALT_TEST_ADMIN_PASSWORD);
    await page.locator('#change-password-confirm').fill(ALT_TEST_ADMIN_PASSWORD);
    await page.locator('#change-password-save-btn').click();
    await waitFor(async () => !(await page.locator('#change-password-error').isHidden()), 'wrong current password error');
    check(
      (await page.locator('#change-password-error').innerText()).includes('Current password is incorrect') &&
        (await page.locator('#change-password-current-error').innerText()).includes('Current password is incorrect') &&
        (await page.locator('#change-password-current').getAttribute('aria-invalid')) === 'true' &&
        (await page.evaluate(() => document.activeElement?.id)) === 'change-password-current' &&
        (await page.locator('#change-password-dialog').isVisible()),
      'signed-in password change rejects a wrong current password and keeps the dialog open',
    );
    await page.locator('#change-password-current').fill(TEST_ADMIN_PASSWORD);
    await page.locator('#change-password-save-btn').click();
    await page.locator('#change-password-dialog').waitFor({ state: 'hidden' });
    await waitFor(async () => (await page.locator('#toast-stack').innerText()).includes('Password changed.'), 'password changed toast');
    check(
      (await page.locator('#app').isVisible()) && (await page.locator('#toast-stack').innerText()).includes('Password changed.'),
      'signed-in password change succeeds with the current password',
    );

    // --- Import from Google ---------------------------------------------------
    await page.locator('#import-btn').click();
    await page.locator('#confirm-dialog').waitFor({ state: 'visible' });
    check(
      (await page.locator('#confirm-title').innerText()).trim() === 'Replace local values with Google values?',
      'Import from Google asks for confirmation',
    );
    await page.locator('#confirm-ok-btn').click();
    await page.locator('#result-dialog').waitFor({ state: 'visible' });
    await waitFor(async () => (await page.locator('#result-title').innerText()).trim() === 'Import complete', 'import result dialog');
    const importText = await page.locator('#result-body').innerText();
    check(
      /3\s+Added/.test(importText) && importText.includes('Read 3 shared contacts from Google'),
      'import result shows 3 added contacts',
    );
    check(importRequests >= 2, 'import followed the feed pages in more than one batch');
    await page.locator('#result-dialog .modal-foot [data-close-dialog]').click();
    await page.locator('#result-dialog').waitFor({ state: 'hidden' });
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 3, 'three imported contact rows');
    check((await page.locator('#stat-total').innerText()).trim() === '3', 'contact summary shows 3 records after import');

    // --- Add contact ----------------------------------------------------------
    await page.locator('#add-btn').click();
    await page.locator('#contact-dialog').waitFor({ state: 'visible' });
    check((await page.locator('#contact-dialog-title').innerText()).trim() === 'Add contact', 'Add contact dialog opens');
    await sleep(80);
    check(
      (await page.evaluate(() => document.activeElement?.id)) === 'contact-first',
      'Add contact keeps focus in the first name field without stealing it later',
    );
    await page.locator('#contact-first').fill('Smoke');
    await page.locator('#contact-last').fill('Tester');
    await page.locator('#contact-email').fill('smoke.tester@example.com');
    await page.locator('#contact-department').fill('Quality');
    check(
      (await page.locator('#contact-first').inputValue()) === 'Smoke' &&
        (await page.locator('#contact-last').inputValue()) === 'Tester' &&
        (await page.locator('#contact-email').inputValue()) === 'smoke.tester@example.com' &&
        (await page.locator('#contact-department').inputValue()) === 'Quality',
      'Add contact form keeps typed values in the matching fields',
    );
    await page.locator('#contact-save-btn').click();
    await page.locator('#contact-dialog').waitFor({ state: 'hidden' });

    const listHeaders = (await page.locator('.contacts-table thead th').allTextContents()).map((text) => text.trim());
    check(
      listHeaders.length === 4 && listHeaders[0] === 'Name' && listHeaders[1] === 'Active status' && listHeaders[2] === 'Sync status' && listHeaders[3] === 'Actions',
      'Contact list has only name, active status, sync status and edit columns',
    );
    const testerRow = page.locator('.contacts-table tbody tr', { hasText: 'Smoke Tester' });
    await testerRow.waitFor({ state: 'visible' });
    await waitFor(async () => {
      const text = await testerRow.innerText();
      return text.includes('Smoke Tester') && text.includes('Not in Google');
    }, 'new contact row');
    const addedText = await testerRow.innerText();
    check(
      addedText.includes('Smoke Tester') &&
        addedText.includes('Not in Google') &&
        !addedText.includes('smoke.tester@example.com') &&
        !addedText.includes('Quality'),
      'Add contact saves the row as pending for Google and hides email and department from the list',
    );
    check((await page.locator('#stat-total').innerText()).trim() === '4', 'contact summary shows 4 records after add');

    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(150);
    const rowLayout = await testerRow.evaluate((row) => {
      const rowRect = row.getBoundingClientRect();
      const statusRect = row.querySelector('.cell-status').getBoundingClientRect();
      const actionsRect = row.querySelector('.cell-actions').getBoundingClientRect();
      const syncRect = row.querySelector('.cell-google').getBoundingClientRect();
      return {
        rowFits: rowRect.left >= 0 && rowRect.right <= window.innerWidth + 1,
        pageFits: document.documentElement.scrollWidth <= window.innerWidth,
        statusAndEditOnFirstLine: Math.abs(actionsRect.top - statusRect.top) < 40,
        syncBelow: syncRect.top >= Math.min(actionsRect.bottom, statusRect.bottom) - 2,
        actionVisible: actionsRect.width > 0 && actionsRect.right <= rowRect.right + 1,
      };
    });
    check(
      rowLayout.rowFits && rowLayout.pageFits && rowLayout.statusAndEditOnFirstLine && rowLayout.syncBelow && rowLayout.actionVisible,
      'contact row fits at 390 px with active status and edit on the first line',
    );
    await page.setViewportSize({ width: 1280, height: 800 });

    // --- Active and sync status filters ----------------------------------------
    await page.locator('#sync-filter').selectOption('synced');
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 3, 'synced filter rows');
    check(
      !(await page.locator('.contacts-table tbody').innerText()).includes('Smoke Tester') &&
        JSON.stringify(await tabCounts(page)) === JSON.stringify({ all: '3', active: '3', inactive: '0' }),
      'sync status filter shows only synced contacts and tab counts match the sync scope',
    );
    await page.locator('#sync-filter').selectOption('pending_create');
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 1, 'not in Google filter rows');
    check(
      (await page.locator('.contacts-table tbody tr').count()) === 1 &&
        (await page.locator('.contacts-table tbody').innerText()).includes('Smoke Tester'),
      'sync status filter shows only contacts that are not in Google',
    );
    await page.locator('.tab[data-filter="inactive"]').click();
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 0 && (await page.locator('#empty-state').isVisible()), 'inactive filter empty state');
    check(
      (await page.locator('.contacts-table tbody tr').count()) === 0 &&
        (await page.locator('#empty-state').innerText()).includes('No contacts match'),
      'active status filter hides active contacts',
    );
    await page.locator('.tab[data-filter="active"]').click();
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 1, 'active filter rows');
    check(
      (await page.locator('.contacts-table tbody tr').count()) === 1 &&
        (await page.locator('.contacts-table tbody').innerText()).includes('Smoke Tester'),
      'active status filter shows only active contacts',
    );
    await page.locator('#search-input').fill('smoke tester');
    await waitFor(
      async () => (await page.locator('.contacts-table tbody tr').count()) === 1 && (await page.locator('.contacts-table tbody').innerText()).includes('Smoke Tester'),
      'combined active, sync and search match',
    );
    check(
      (await page.locator('.contacts-table tbody').innerText()).includes('Smoke Tester') &&
        JSON.stringify(await tabCounts(page)) === JSON.stringify({ all: '1', active: '1', inactive: '0' }),
      'active status, sync status and search filters combine for a matching contact and tab counts',
    );
    await page.locator('#search-input').fill('maya');
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 0 && (await page.locator('#empty-state').isVisible()), 'combined active, sync and search no match');
    check(
      (await page.locator('.contacts-table tbody tr').count()) === 0 &&
        (await page.locator('#empty-state').innerText()).includes('No contacts match'),
      'active status, sync status and search filters combine to hide a non-matching contact',
    );
    await page.locator('.tab[data-filter="inactive"]').click();
    await page.locator('#search-input').fill('smoke');
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 0 && (await page.locator('#empty-state').isVisible()), 'inactive combined empty state');
    await page.locator('#empty-state [data-empty-action="clear"]').click();
    await waitFor(
      async () =>
        (await page.locator('.contacts-table tbody tr').count()) === 4 &&
        (await page.locator('#search-input').inputValue()) === '' &&
        (await page.locator('#sync-filter').inputValue()) === 'all' &&
        (await page.locator('.tab[data-filter="all"]').getAttribute('aria-pressed')) === 'true' &&
        (await page.locator('.tab[data-filter="inactive"]').getAttribute('aria-pressed')) === 'false',
      'clear resets combined filters',
    );
    check(
      (await page.locator('.contacts-table tbody tr').count()) === 4 &&
        (await page.locator('#search-input').inputValue()) === '' &&
        (await page.locator('#sync-filter').inputValue()) === 'all' &&
        (await page.locator('.tab[data-filter="all"]').getAttribute('aria-pressed')) === 'true',
      'Clear resets the active status, sync status and search filters together',
    );

    // --- Sorting --------------------------------------------------------------
    const rowNames = async () => (await page.locator('.contacts-table tbody .name-link').allInnerTexts()).map((text) => text.trim());
    const sortedNames = async (expected) => {
      let names = [];
      try {
        await waitFor(async () => {
          names = await rowNames();
          return JSON.stringify(names) === JSON.stringify(expected);
        }, `sorted rows ${expected.join(', ')}`);
        return true;
      } catch {
        return false;
      }
    };
    check(
      await sortedNames(['Fitzgerald', 'Maya Chen', 'Liam Okafor', 'Smoke Tester']),
      'contacts sort by last name A to Z by default',
    );
    await page.locator('#sort-filter').selectOption('first_asc');
    check(
      await sortedNames(['Fitzgerald', 'Liam Okafor', 'Maya Chen', 'Smoke Tester']),
      'contacts sort by first name A to Z',
    );
    await page.locator('#sort-filter').selectOption('first_desc');
    check(
      await sortedNames(['Smoke Tester', 'Maya Chen', 'Liam Okafor', 'Fitzgerald']),
      'contacts sort by first name Z to A',
    );
    await page.locator('#sort-filter').selectOption('last_desc');
    check(
      await sortedNames(['Smoke Tester', 'Liam Okafor', 'Maya Chen', 'Fitzgerald']),
      'contacts sort by last name Z to A',
    );
    await page.locator('#sort-filter').selectOption('last_asc');
    await waitFor(async () => JSON.stringify(await rowNames()) === JSON.stringify(['Fitzgerald', 'Maya Chen', 'Liam Okafor', 'Smoke Tester']), 'default sort restored');

    // --- Search ---------------------------------------------------------------
    await page.locator('#sort-filter').selectOption('first_desc');
    await waitFor(
      async () => JSON.stringify(await rowNames()) === JSON.stringify(['Smoke Tester', 'Maya Chen', 'Liam Okafor', 'Fitzgerald']),
      'sort chosen before search',
    );
    await page.locator('#search-input').fill('chen maya');
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 1, 'search by full name rows');
    check(
      (await page.locator('.contacts-table tbody tr').count()) === 1 && (await rowNames())[0] === 'Maya Chen',
      'search matches a full name in any word order',
    );
    check(
      JSON.stringify(await tabCounts(page)) === JSON.stringify({ all: '1', active: '1', inactive: '0' }),
      'tab counts follow the search text',
    );
    await page.locator('#search-input').fill('quality');
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 1 && (await rowNames())[0] === 'Smoke Tester', 'search by department rows');
    check((await rowNames())[0] === 'Smoke Tester', 'search matches the department even when the column is hidden');
    await page.locator('#search-input').fill('smoke.tester@example.com');
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 1 && (await rowNames())[0] === 'Smoke Tester', 'search by email rows');
    check((await rowNames())[0] === 'Smoke Tester', 'search matches the email address even when the column is hidden');
    await page.locator('#search-input').fill('no-such-contact');
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 0 && (await page.locator('#empty-state').isVisible()), 'search empty state');
    await page.locator('#empty-state [data-empty-action="clear"]').click();
    await waitFor(
      async () => (await page.locator('.contacts-table tbody tr').count()) === 4 && (await page.locator('#search-input').inputValue()) === '',
      'clear search restores rows',
    );
    check(
      (await page.locator('.contacts-table tbody tr').count()) === 4 &&
        (await page.locator('#search-input').inputValue()) === '' &&
        (await page.locator('#sort-filter').inputValue()) === 'first_desc' &&
        JSON.stringify(await rowNames()) === JSON.stringify(['Smoke Tester', 'Maya Chen', 'Liam Okafor', 'Fitzgerald']),
      'Clear search and filters restores rows and keeps the sort order',
    );
    await page.locator('#sort-filter').selectOption('last_asc');
    await waitFor(async () => JSON.stringify(await rowNames()) === JSON.stringify(['Fitzgerald', 'Maya Chen', 'Liam Okafor', 'Smoke Tester']), 'default sort restored after clear');

    // --- Accent-insensitive search ---------------------------------------------
    await page.locator('#add-btn').click();
    await page.locator('#contact-dialog').waitFor({ state: 'visible' });
    await page.locator('#contact-first').fill('Élodie');
    await page.locator('#contact-last').fill('Café');
    await page.locator('#contact-email').fill('elodie.cafe@example.com');
    await page.locator('#contact-department').fill('Qualité');
    await page.locator('#contact-save-btn').click();
    await page.locator('#contact-dialog').waitFor({ state: 'hidden' });
    const accentedRow = page.locator('.contacts-table tbody tr', { hasText: 'Élodie Café' });
    await accentedRow.waitFor({ state: 'visible' });

    const expectSearchRows = async (query, expected) => {
      await page.locator('#search-input').fill(query);
      try {
        await waitFor(async () => JSON.stringify(await rowNames()) === JSON.stringify(expected), `search rows for ${query}`);
        return true;
      } catch {
        return false;
      }
    };
    check(
      await expectSearchRows('elodie cafe', ['Élodie Café']),
      'search matches an accented name when the query has no accents',
    );
    check(
      await expectSearchRows('qualite', ['Élodie Café']),
      'search matches an accented department when the query has no accents',
    );
    check(
      await expectSearchRows('máya', ['Maya Chen']),
      'search matches an unaccented name when the query has an accent',
    );

    await page.locator('#search-input').fill('');
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 5, 'accent contact restored after search');
    await accentedRow.getByRole('button', { name: 'Edit Élodie Café' }).click();
    await page.locator('#contact-dialog').waitFor({ state: 'visible' });
    await page.locator('#delete-contact-btn').click();
    await page.locator('#confirm-dialog').waitFor({ state: 'visible' });
    await page.locator('#confirm-ok-btn').click();
    await page.locator('#contact-dialog').waitFor({ state: 'hidden' });
    await waitFor(async () => (await page.locator('.contacts-table tbody tr').count()) === 4, 'accent contact removed');

    // --- Edit contact ---------------------------------------------------------
    await testerRow.getByRole('button', { name: 'Edit Smoke Tester' }).click();
    await page.locator('#contact-dialog').waitFor({ state: 'visible' });
    check((await page.locator('#contact-dialog-title').innerText()).trim() === 'Edit contact', 'Edit contact dialog opens');
    check((await page.locator('#contact-email').inputValue()) === 'smoke.tester@example.com', 'edit form shows the saved email');
    check((await page.locator('#contact-department').inputValue()) === 'Quality', 'edit form shows the saved department');
    await page.locator('#contact-last').fill('Updated');
    await page.locator('#contact-department').fill('Smoke Team');
    await page.locator('#contact-save-btn').click();
    await page.locator('#contact-dialog').waitFor({ state: 'hidden' });
    const editedRow = page.locator('.contacts-table tbody tr', { hasText: 'Smoke Updated' });
    await editedRow.waitFor({ state: 'visible' });
    await waitFor(async () => {
      const text = await editedRow.innerText();
      return text.includes('Smoke Updated') && text.includes('Not in Google');
    }, 'edited contact row');
    const editedText = await editedRow.innerText();
    check(
      editedText.includes('Smoke Updated') &&
        !editedText.includes('Smoke Team') &&
        !editedText.includes('Quality') &&
        !editedText.includes('smoke.tester@example.com'),
      'Edit contact saves name changes and keeps email and department out of the list',
    );

    // --- Status toggle --------------------------------------------------------
    await editedRow.getByRole('button', { name: 'Mark Smoke Updated inactive' }).click();
    await waitFor(async () => {
      const text = await editedRow.innerText();
      return text.includes('Inactive') && text.includes('Local only');
    }, 'inactive local status');
    check(
      (await editedRow.innerText()).includes('Local only') &&
        JSON.stringify(await tabCounts(page)) === JSON.stringify({ all: '4', active: '3', inactive: '1' }),
      'status toggle to inactive keeps the contact local only and shows a nonzero inactive tab count',
    );

    await editedRow.getByRole('button', { name: 'Mark Smoke Updated active' }).click();
    await waitFor(async () => {
      const text = await editedRow.innerText();
      return text.includes('Active') && text.includes('Not in Google');
    }, 'active pending create status');
    check((await page.locator('#stat-inactive').innerText()).trim() === '0', 'status toggle back to active clears the inactive count');

    // --- Sync to Google -------------------------------------------------------
    await page.locator('#sync-btn').click();
    await page.locator('#confirm-dialog').waitFor({ state: 'visible' });
    const confirmBody = await page.locator('#confirm-body').innerText();
    check(
      (await page.locator('#confirm-title').innerText()).trim() === 'Sync these changes to Google?' && /Add to Google\s*1/.test(confirmBody),
      'Sync asks for confirmation with 1 pending add',
    );
    await page.locator('#confirm-ok-btn').click();
    await page.locator('#result-dialog').waitFor({ state: 'visible' });
    await waitFor(async () => (await page.locator('#result-title').innerText()).trim() === 'Sync complete', 'sync result dialog');
    const syncText = await page.locator('#result-body').innerText();
    check(/1\s+Google change saved/.test(syncText) && /1\s+Added/.test(syncText), 'sync result reports 1 added contact');
    await page.locator('#result-dialog .modal-foot [data-close-dialog]').click();
    await page.locator('#result-dialog').waitFor({ state: 'hidden' });
    await waitFor(async () => (await editedRow.innerText()).includes('Synced'), 'contact shows synced');
    check((await page.locator('#stat-pending').innerText()).trim() === '0', 'pending changes returns to 0 after sync');

    const mockResponse = await fetch(`${MOCK}/__mock/state`, { signal: AbortSignal.timeout(15000) });
    const mock = await mockResponse.json();
    const syncedContact = (mock.contacts || []).find((contact) => contact.email === 'smoke.tester@example.com');
    check(
      Boolean(syncedContact) && syncedContact.firstName === 'Smoke' && syncedContact.lastName === 'Updated' && syncedContact.department === 'Smoke Team',
      'Google has the edited contact values after sync',
    );

    // --- Scheduled sync card: switch state, recent runs, layout ----------------
    const scheduleToggle = page.locator('#schedule-toggle');
    const schedulePut = page.waitForResponse(
      (response) => response.url() === `${APP}/api/schedule` && response.request().method() === 'PUT',
    );
    await page.locator('label.switch[for="schedule-toggle"]').click();
    await page.locator('#confirm-dialog').waitFor({ state: 'visible' });
    check(
      (await page.locator('#confirm-title').innerText()).trim() === 'Turn on scheduled sync?',
      'turning on scheduled sync asks for confirmation',
    );
    await page.locator('#confirm-ok-btn').click();
    const scheduleOnResponse = await schedulePut;
    if (scheduleOnResponse.status() !== 200) throw new Error(`Turning on scheduled sync returned ${scheduleOnResponse.status()}.`);
    await waitFor(
      async () => (await scheduleToggle.isChecked()) && (await page.locator('#schedule-toggle-label').innerText()).trim() === 'On',
      'Scheduled sync switch on',
    );
    check(
      (await scheduleToggle.isChecked()) &&
        (await page.locator('#schedule-card').evaluate((card) => card.classList.contains('is-on'))) &&
        (await page.locator('#schedule-toggle-label').innerText()).trim() === 'On' &&
        (await page.locator('#schedule-description').innerText()).includes('Pending changes go to Google'),
      'Scheduled sync card shows the switch On state',
    );

    for (let run = 0; run < 2; run += 1) {
      const status = await page.evaluate(async () => {
        const response = await fetch('/__scheduled', { method: 'POST' });
        return response.status;
      });
      if (status !== 200) throw new Error(`Scheduled run trigger returned ${status}.`);
    }

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#app').waitFor({ state: 'visible' });
    await waitFor(
      async () => (await page.locator('#schedule-card .schedule-run').count()) >= 2,
      'Scheduled sync recent run rows',
    );
    const runRows = page.locator('#schedule-card .schedule-run');
    const runCount = await runRows.count();
    const runTexts = await runRows.allInnerTexts();
    const runPills = await page.locator('#schedule-card .schedule-run .schedule-status').allInnerTexts();
    const runTimes = await page.locator('#schedule-card .schedule-run .schedule-run-time').allInnerTexts();
    check(
      runCount >= 2 &&
        runCount <= 5 &&
        runTexts[0].includes('No pending changes.') &&
        runTexts[0].includes('Complete') &&
        runTimes.every((text) => text.trim().length > 0) &&
        runPills.every((text) => text.trim().length > 0),
      'Scheduled sync card shows recent run history rows',
    );

    const scheduleLayout = () =>
      page.evaluate(() => {
        const card = document.querySelector('#schedule-card');
        const runs = [...document.querySelectorAll('#schedule-card .schedule-run')];
        const switchControl = document.querySelector('label.switch[for="schedule-toggle"]');
        const cardRect = card.getBoundingClientRect();
        const switchRect = switchControl.getBoundingClientRect();
        const inView = (rect) => rect.left >= -1 && rect.right <= window.innerWidth + 1;
        return {
          pageFits: document.documentElement.scrollWidth <= window.innerWidth + 1,
          cardFits: card.scrollWidth <= card.clientWidth + 1 && inView(cardRect),
          switchVisible: switchRect.width > 0 && switchRect.height > 0 && inView(switchRect),
          runsFit: runs.length >= 2 && runs.every((run) => {
            const rect = run.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && rect.left >= cardRect.left - 1 && rect.right <= cardRect.right + 1 && inView(rect);
          }),
        };
      });

    const desktopLayout = await scheduleLayout();
    check(
      desktopLayout.pageFits && desktopLayout.cardFits && desktopLayout.switchVisible && desktopLayout.runsFit,
      'Scheduled sync card has no layout overflow at 1280 px',
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(150);
    const narrowLayout = await scheduleLayout();
    check(
      narrowLayout.pageFits && narrowLayout.cardFits && narrowLayout.switchVisible && narrowLayout.runsFit,
      'Scheduled sync card has no layout overflow at 390 px',
    );
    await page.setViewportSize({ width: 1280, height: 800 });

    await sleep(200);
    check(consoleErrors.length === 0, `browser console has no errors${consoleErrors.length ? `: ${consoleErrors[0]}` : ''}`);
    check(pageErrors.length === 0, `page has no uncaught errors${pageErrors.length ? `: ${pageErrors[0]}` : ''}`);

    // --- Scheduled sync switch when Google settings are missing ----------------
    await checkMissingGoogleSwitch(browser);

    // --- First Google setup from the login screen ------------------------------
    await checkLoginSetup(browser);

    // --- Sign out refreshes the login screen state -----------------------------
    await page.locator('#logout-btn').click();
    await page.locator('#auth-view').waitFor({ state: 'visible' });
    await waitFor(async () => (await page.locator('#local-login-form').isVisible()), 'local sign-in after sign out');
    check(
      (await page.locator('#local-login-form').isVisible()) &&
        (await page.locator('#auth-google-settings-btn').isHidden()),
      'sign out shows local sign-in and hides Google setup when Google is configured',
    );
  } catch (error) {
    failures.push(`Smoke test crashed: ${error instanceof Error ? error.message : String(error)}`);
    console.error('Smoke test crashed:', error);
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    try {
      await cleanupData();
    } catch (error) {
      failures.push(`Cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      console.error('Smoke cleanup failed:', error);
    } finally {
      restoreSavedGoogleSettings(savedSettingsBackup);
      savedSettingsBackup = null;
      restoreSavedAdminAccount(savedAdminBackup);
      savedAdminBackup = null;
    }
  }

  console.log(`\n${passed} checks passed, ${failures.length} failed.`);
  if (failures.length > 0) {
    console.error('Failed checks:\n - ' + failures.join('\n - '));
    process.exitCode = 1;
  }
}

main();
