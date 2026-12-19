// Live check for the scheduled sync handler against the local mock.
// Start the mock and the local server first:
//   npm run mock:google
//   npm run dev
// Then run: npm run scheduled-check

import { localAdminLogin } from './local-admin.mjs';
import { resetAdminAccountToDefault, restoreSavedAdminAccount, takeSavedAdminAccount } from './saved-admin-account.mjs';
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(path, { method = 'GET', body, sendCookie = true } = {}) {
  const headers = {};
  if (sendCookie && cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${APP}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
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
  if (result.status !== 200) throw new Error(`GET /api/contacts returned ${result.status}`);
  return result.data.contacts || [];
}

async function schedule() {
  const result = await api('/api/schedule');
  if (result.status !== 200) throw new Error(`GET /api/schedule returned ${result.status}`);
  return result.data.schedule;
}

async function triggerAndWaitForNewRun(previousLastRunAt) {
  await triggerScheduled();
  let state = null;
  const changed = await waitFor(async () => {
    state = await schedule();
    return state.last_run_at !== previousLastRunAt;
  }, 6000);
  return { changed, state };
}

async function triggerScheduled() {
  const cron = encodeURIComponent('*/15 * * * *');
  const response = await fetch(`${APP}/__scheduled?cron=${cron}`);
  const text = await response.text().catch(() => '');
  if (!response.ok) throw new Error(`Scheduled trigger returned ${response.status}: ${text}`);
}

async function waitFor(predicate, timeoutMs = 6000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await sleep(200);
  }
  return false;
}

async function syncAll() {
  let afterId = 0;
  for (let batch = 0; batch < 1000; batch += 1) {
    const result = await api('/api/sync', { method: 'POST', body: afterId > 0 ? { after_id: afterId } : undefined });
    if (result.status !== 200) throw new Error(`Sync returned ${result.status}: ${result.data.error || ''}`);
    const summary = result.data.summary || {};
    if (!summary.has_more) return result;
    const nextAfter = Number(summary.next_after_id);
    if (!Number.isSafeInteger(nextAfter) || nextAfter <= afterId) throw new Error('Sync returned an invalid next_after_id.');
    afterId = nextAfter;
  }
  throw new Error('Sync did not finish after 1000 batches.');
}

/** Remove test rows through the API and reset the mock. */
async function cleanup() {
  await api('/api/schedule', { method: 'PUT', body: { enabled: false } });
  const rows = await contacts();
  for (const contact of rows) {
    if (contact.active || contact.google_id) {
      await api(`/api/contacts/${contact.id}/status`, { method: 'PATCH', body: { active: false } });
    }
  }
  if (rows.length > 0) await syncAll();
  for (const contact of await contacts()) {
    const result = await api(`/api/contacts/${contact.id}`, { method: 'DELETE' });
    if (result.status !== 200) throw new Error(`Cleanup delete returned ${result.status}`);
  }
  clearSavedGoogleSettings();
  await fetch(`${MOCK}/__mock/reset`, { method: 'POST' });
}

async function main() {
  savedSettingsBackup = takeSavedGoogleSettings();
  savedAdminBackup = takeSavedAdminAccount();
  resetAdminAccountToDefault();
  const login = await localAdminLogin(APP);
  cookie = login.cookie;

  await cleanup();
  const seedResponse = await fetch(`${MOCK}/__mock/seed`, { method: 'POST' });
  if (!seedResponse.ok) throw new Error(`Mock seed returned ${seedResponse.status}.`);
  const baseline = await schedule();
  check(baseline.enabled === false, 'check starts with scheduled sync off');
  check(Array.isArray(baseline.runs) && baseline.runs.length <= 5, 'schedule response includes up to 5 recent runs');
  const baselineRunCount = baseline.runs.length;

  // Off: a pending contact stays pending and last-run info does not change.
  const beforeOff = baseline;
  const offOne = await api('/api/contacts', {
    method: 'POST',
    body: { first_name: 'Off', last_name: 'One', email: 'scheduled.off.one@example.com', department: 'Test', active: true },
  });
  const offOneId = offOne.data.contact.id;
  await triggerScheduled();
  await sleep(600);
  const offOneRow = (await contacts()).find((contact) => contact.id === offOneId);
  const afterOff = await schedule();
  check(offOneRow?.sync_state === 'pending_create' && offOneRow.google_id === null, 'a scheduled run does nothing while turned off');
  check(afterOff.last_run_at === beforeOff.last_run_at, 'a turned-off run does not change last-run info');

  // On: the scheduled handler syncs pending work and records the result.
  const enabled = await api('/api/schedule', { method: 'PUT', body: { enabled: true } });
  check(enabled.status === 200 && enabled.data.schedule.enabled === true, 'scheduled sync can be turned on');
  await triggerScheduled();
  const synced = await waitFor(async () => {
    const row = (await contacts()).find((contact) => contact.id === offOneId);
    const state = await schedule();
    return row?.sync_state === 'synced' && state.last_run_at !== beforeOff.last_run_at;
  });
  const contactAfterOn = (await contacts()).find((contact) => contact.id === offOneId);
  const stateAfterOn = await schedule();
  const mockAfterOn = await (await fetch(`${MOCK}/__mock/state`)).json();
  check(synced && Boolean(contactAfterOn?.google_id), 'a scheduled run syncs pending changes when turned on');
  check(
    mockAfterOn.contacts.some((contact) => contact.email === 'scheduled.off.one@example.com'),
    'the scheduled run added the contact in Google',
  );
  check(
    stateAfterOn.last_status === 'success' && /1 change sent to Google/.test(stateAfterOn.last_message || ''),
    'the scheduled run records a successful summary',
  );
  check(
    stateAfterOn.runs.length === Math.min(5, baselineRunCount + 1) &&
      stateAfterOn.runs[0].run_at === stateAfterOn.last_run_at &&
      stateAfterOn.runs[0].status === 'success' &&
      /1 change sent to Google/.test(stateAfterOn.runs[0].message || ''),
    'the successful run is saved at the top of the run history',
  );

  // Off again: a later run does not sync a new pending contact.
  await api('/api/schedule', { method: 'PUT', body: { enabled: false } });
  const offTwo = await api('/api/contacts', {
    method: 'POST',
    body: { first_name: 'Off', last_name: 'Two', email: 'scheduled.off.two@example.com', department: 'Test', active: true },
  });
  const offTwoId = offTwo.data.contact.id;
  await triggerScheduled();
  await sleep(600);
  const offTwoRow = (await contacts()).find((contact) => contact.id === offTwoId);
  const afterSecondOff = await schedule();
  check(offTwoRow?.sync_state === 'pending_create' && offTwoRow.google_id === null, 'turning scheduled sync off stops later runs');
  check(
    afterSecondOff.enabled === false && afterSecondOff.last_run_at === stateAfterOn.last_run_at,
    'the turned-off run leaves the switch off and last-run info unchanged',
  );

  // Batched scheduled sync: 12 pending contacts need two cron runs.
  const enabledAgain = await api('/api/schedule', { method: 'PUT', body: { enabled: true } });
  check(enabledAgain.status === 200 && enabledAgain.data.schedule.enabled === true, 'scheduled sync can be turned on for a batch test');
  for (let index = 1; index <= 11; index += 1) {
    const created = await api('/api/contacts', {
      method: 'POST',
      body: {
        first_name: 'Scheduled',
        last_name: `Batch ${String(index).padStart(2, '0')}`,
        email: `scheduled.batch${String(index).padStart(2, '0')}@example.com`,
        department: 'Test',
        active: true,
      },
    });
    if (created.status !== 201) throw new Error(`Could not create scheduled batch contact ${index}: ${created.status}`);
  }
  const pendingBeforeBatch = (await contacts()).filter((contact) =>
    ['pending_create', 'pending_update', 'pending_delete'].includes(contact.sync_state),
  ).length;
  check(pendingBeforeBatch === 12, 'scheduled batch test has 12 pending contacts');

  const beforeFirstBatch = await schedule();
  await triggerScheduled();
  const firstBatchDone = await waitFor(async () => {
    const rows = await contacts();
    const pending = rows.filter((contact) => ['pending_create', 'pending_update', 'pending_delete'].includes(contact.sync_state)).length;
    const state = await schedule();
    return pending === 2 && state.last_run_at !== beforeFirstBatch.last_run_at;
  });
  const afterFirstBatch = await schedule();
  check(firstBatchDone, 'first scheduled run syncs one batch of 10 and leaves 2 pending');
  check(
    afterFirstBatch.last_status === 'success' &&
      /10 changes sent to Google/.test(afterFirstBatch.last_message || '') &&
      /2 contacts remain pending for the next run/.test(afterFirstBatch.last_message || ''),
    'first scheduled batch reports that more contacts remain',
  );
  check(
    afterFirstBatch.runs.length === Math.min(5, stateAfterOn.runs.length + 1) &&
      /2 contacts remain pending for the next run/.test(afterFirstBatch.runs[0].message || ''),
    'first batch run is added to the run history',
  );

  await triggerScheduled();
  const secondBatchDone = await waitFor(async () => {
    const rows = await contacts();
    const pending = rows.filter((contact) => ['pending_create', 'pending_update', 'pending_delete'].includes(contact.sync_state)).length;
    const state = await schedule();
    return pending === 0 && state.last_run_at !== afterFirstBatch.last_run_at;
  });
  const afterSecondBatch = await schedule();
  const mockAfterBatch = await (await fetch(`${MOCK}/__mock/state`)).json();
  check(secondBatchDone, 'second scheduled run finishes the remaining pending contacts');
  check(
    afterSecondBatch.last_status === 'success' &&
      /2 changes sent to Google/.test(afterSecondBatch.last_message || '') &&
      !/remain pending/.test(afterSecondBatch.last_message || ''),
    'second scheduled batch records a complete summary',
  );
  check(
    afterSecondBatch.runs.length === Math.min(5, afterFirstBatch.runs.length + 1) &&
      /2 changes sent to Google/.test(afterSecondBatch.runs[0].message || '') &&
      !/remain pending/.test(afterSecondBatch.runs[0].message || ''),
    'second batch run is added to the run history',
  );
  check(
    mockAfterBatch.contacts.filter((contact) => contact.email.startsWith('scheduled.batch')).length === 11,
    'all 11 scheduled batch contacts are in Google',
  );

  // Scheduled delete: a linked contact marked inactive is removed from Google.
  const linked = (await contacts()).find((contact) => contact.email === 'scheduled.batch01@example.com');
  if (!linked) throw new Error('Could not find the linked batch contact for the scheduled delete test.');
  const marked = await api(`/api/contacts/${linked.id}/status`, { method: 'PATCH', body: { active: false } });
  check(
    marked.status === 200 && marked.data.contact.sync_state === 'pending_delete',
    'marking a scheduled linked contact inactive queues removal from Google',
  );
  const beforeDelete = await schedule();
  await triggerScheduled();
  const deleteDone = await waitFor(async () => {
    const row = (await contacts()).find((contact) => contact.id === linked.id);
    const state = await schedule();
    return row?.sync_state === 'none' && row?.google_id === null && row?.active === false && state.last_run_at !== beforeDelete.last_run_at;
  });
  const afterDelete = await schedule();
  const mockAfterDelete = await (await fetch(`${MOCK}/__mock/state`)).json();
  check(deleteDone, 'a scheduled run deletes an inactive linked contact from Google');
  check(
    !mockAfterDelete.contacts.some((contact) => contact.email === 'scheduled.batch01@example.com'),
    'the deleted contact is gone from Google after the scheduled run',
  );
  check(
    afterDelete.last_status === 'success' &&
      /1 change sent to Google \(1 deleted\)/.test(afterDelete.last_message || '') &&
      afterDelete.runs[0]?.run_at === afterDelete.last_run_at &&
      afterDelete.runs[0]?.status === 'success' &&
      /1 change sent to Google \(1 deleted\)/.test(afterDelete.runs[0]?.message || ''),
    'the scheduled delete records a successful summary and history entry',
  );

  // Scheduled update: an edited linked contact is updated in Google.
  const toEdit = (await contacts()).find((contact) => contact.email === 'scheduled.batch02@example.com');
  if (!toEdit) throw new Error('Could not find the linked batch contact for the scheduled edit test.');
  const edited = await api(`/api/contacts/${toEdit.id}`, {
    method: 'PUT',
    body: {
      first_name: 'Scheduled',
      last_name: 'Batch Edited',
      email: 'scheduled.batch02@example.com',
      department: 'Updated Team',
      active: true,
    },
  });
  check(
    edited.status === 200 && edited.data.contact.sync_state === 'pending_update' && edited.data.contact.department === 'Updated Team',
    'editing a scheduled linked contact queues a Google update',
  );
  const beforeEdit = await schedule();
  await triggerScheduled();
  const editDone = await waitFor(async () => {
    const row = (await contacts()).find((contact) => contact.id === toEdit.id);
    const state = await schedule();
    return row?.sync_state === 'synced' && row?.department === 'Updated Team' && state.last_run_at !== beforeEdit.last_run_at;
  });
  const afterEdit = await schedule();
  const mockAfterEdit = await (await fetch(`${MOCK}/__mock/state`)).json();
  const googleEdited = mockAfterEdit.contacts.find((contact) => contact.email === 'scheduled.batch02@example.com');
  check(
    editDone &&
      googleEdited?.firstName === 'Scheduled' &&
      googleEdited?.lastName === 'Batch Edited' &&
      googleEdited?.department === 'Updated Team',
    'a scheduled run updates an edited linked contact in Google',
  );
  check(
    afterEdit.last_status === 'success' &&
      /1 change sent to Google \(1 updated\)/.test(afterEdit.last_message || ''),
    'the scheduled update records a successful summary',
  );
  check(
    afterEdit.runs.length === Math.min(5, afterDelete.runs.length + 1) &&
      afterEdit.runs[0]?.run_at === afterEdit.last_run_at &&
      afterEdit.runs[0]?.status === 'success' &&
      /1 change sent to Google \(1 updated\)/.test(afterEdit.runs[0]?.message || '') &&
      !/remain pending/.test(afterEdit.runs[0]?.message || ''),
    'the newest run history entry shows success and the update summary',
  );

  // Repeated failures: the same failing contact stays pending and fills run history.
  const duplicate = await api('/api/contacts', {
    method: 'POST',
    body: { first_name: 'Scheduled', last_name: 'Failure', email: 'maya.chen@partner.example', department: 'Test', active: true },
  });
  if (duplicate.status !== 201) throw new Error(`Could not create failing contact: ${duplicate.status}`);
  let previousRunAt = afterEdit.last_run_at;
  let lastFailureState = afterEdit;
  let failuresChanged = true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await triggerAndWaitForNewRun(previousRunAt);
    if (!result.changed) failuresChanged = false;
    lastFailureState = result.state;
    previousRunAt = result.state.last_run_at;
  }
  check(failuresChanged, 'three scheduled runs complete for the failing contact');
  check(
    lastFailureState.runs.length === Math.min(5, afterEdit.runs.length + 3) &&
      lastFailureState.runs[0].run_at === lastFailureState.last_run_at &&
      ['issues', 'issues', 'issues'].every((status, index) => lastFailureState.runs[index]?.status === status) &&
      /1 contact failed and stays pending/.test(lastFailureState.runs[0].message || ''),
    'repeated failed runs are kept in recent run history',
  );
  check(
    (await contacts()).find((contact) => contact.email === 'maya.chen@partner.example')?.sync_state === 'pending_create',
    'the failed contact stays pending after repeated runs',
  );

  await cleanup();
  check((await contacts()).length === 0, 'check cleanup removes the test contacts');

  restoreSavedGoogleSettings(savedSettingsBackup);
  savedSettingsBackup = null;
  restoreSavedAdminAccount(savedAdminBackup);
  savedAdminBackup = null;
  console.log(`\n${passed} checks passed, ${failures.length} failed.`);
  if (failures.length > 0) {
    console.error('Failed checks:\n - ' + failures.join('\n - '));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  restoreSavedGoogleSettings(savedSettingsBackup);
  restoreSavedAdminAccount(savedAdminBackup);
  console.error('Scheduled check crashed:', error);
  process.exitCode = 1;
});
