// Local admin account helpers for the dev checks.
const REQUEST_TIMEOUT_MS = 15000;

export const DEFAULT_ADMIN_USERNAME = 'admin';
export const DEFAULT_ADMIN_PASSWORD = 'password';
export const TEST_ADMIN_PASSWORD = 'test-password-123';
export const ALT_TEST_ADMIN_PASSWORD = 'another-password-456';

function getSetCookies(response) {
  return typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
}

function sessionCookieOf(response) {
  const cookie = getSetCookies(response).find((item) => item.startsWith('contacts_session='));
  return cookie ? cookie.split(';')[0] : '';
}

async function postJson(appUrl, path, { cookie = '', body = {} } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${appUrl}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }
  return { status: response.status, data, cookie: sessionCookieOf(response) };
}

export function loginLocal(appUrl, username = DEFAULT_ADMIN_USERNAME, password = DEFAULT_ADMIN_PASSWORD) {
  return postJson(appUrl, '/api/auth/local/login', { body: { username, password } });
}

export function changeLocalPassword(appUrl, cookie, newPassword, currentPassword = '') {
  const body = currentPassword ? { current_password: currentPassword, new_password: newPassword } : { new_password: newPassword };
  return postJson(appUrl, '/api/auth/local/change-password', { cookie, body });
}

/** Sign in with the local admin account and change the default password when required. */
export async function localAdminLogin(appUrl) {
  const attempts = [
    [DEFAULT_ADMIN_USERNAME, DEFAULT_ADMIN_PASSWORD],
    [DEFAULT_ADMIN_USERNAME, TEST_ADMIN_PASSWORD],
    [DEFAULT_ADMIN_USERNAME, ALT_TEST_ADMIN_PASSWORD],
  ];
  let last = null;
  for (const [username, password] of attempts) {
    const login = await loginLocal(appUrl, username, password);
    last = login;
    if (login.status !== 200) continue;
    if (login.data.mustChangePassword) {
      const changed = await changeLocalPassword(appUrl, login.cookie, TEST_ADMIN_PASSWORD);
      if (changed.status !== 200) {
        throw new Error(`Local admin password change failed (${changed.status}): ${changed.data.error || ''}`);
      }
      return { cookie: changed.cookie, changedPassword: true, login };
    }
    return { cookie: login.cookie, changedPassword: false, login };
  }
  throw new Error(`Local admin sign-in failed (${last?.status ?? 'no response'}): ${last?.data?.error || ''}`);
}
