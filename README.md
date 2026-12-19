# Google Workspace Shared Contacts Manager

A small admin app for the **Google Workspace domain shared contacts** list. A local SQLite file is your working list. Google Workspace is the shared address book.

- **Local Node server + static site**: one local server serves the JSON API and the admin page.
- **Local SQLite file** (`data/contacts.sqlite`): stores first name, last name, email address, department name, active/inactive status, and the link back to the Google contact. No Cloudflare account or D1 database is needed.
- **CSV import and export**: download all contacts as a CSV backup, and add new contacts in bulk from a CSV file.
- **Google Domain Shared Contacts API**: Atom/XML feed with OAuth 2.0. Use an OAuth refresh token (recommended) or a service account with domain-wide delegation.
- **Local admin sign-in**: sign in with the local admin account. The default user name is `admin` and the default password is `password`. The first sign-in requires a new password before the app APIs open. After that, use **Change password** in the top bar with the current password. The login page uses the local account only. Sessions are stored as hashes in SQLite.
- **Optional scheduled sync**: the local server checks every 15 minutes and can send pending changes to Google automatically. It stays off until an admin turns it on in the app.

> The Domain Shared Contacts API manages **external** contacts that are shared with everyone in the domain. Do not use it for internal Workspace users or Google Groups; those belong to the Directory API. Google can take up to 24 hours to show changes in autocomplete and the contact manager.

---

## What the buttons do

### Import from Google

Reads **every page** of the domain shared contacts feed and saves each contact in SQLite as **active**. It reads one feed page per request (up to 100 contacts), and the admin page continues automatically until the feed ends.

| Google field | SQLite field |
| --- | --- |
| `gd:givenName` | `first_name` |
| `gd:familyName` | `last_name` |
| primary `gd:email` address, lower-cased | `email` |
| `gd:orgDepartment` on the work organization | `department` |

- If `givenName` and `familyName` are missing, the full name is split into first name and last name. A single-word name goes in `first_name` and `last_name` stays empty.
- A company name in `gd:orgName` alone is **not** treated as a department. The app stores the department in `gd:orgDepartment`. When the app creates an organization or updates one whose company field only copied the department, it also fills `gd:orgName` with the department.
- Existing SQLite rows are matched by Google contact id first, then by email. A match is overwritten with the Google values and marked active.
- New contacts are inserted as active.
- Contacts without a valid email address are skipped and listed in the result dialog. Entries repeated on the same feed page are also skipped.
- **Import wins over local edits.** Re-importing turns inactive contacts that still exist in Google active again and replaces pending edits. Run **Sync** first if you want to keep local changes. The confirmation dialog warns about this.
- SQLite rows that are not in the Google feed are left alone by Import.

### Sync to Google

Sends only pending changes to Google. Already-synced contacts are skipped.

| SQLite state | Google action |
| --- | --- |
| Active, never sent to Google | Create a shared contact (`POST`) |
| Active, linked, edited since last sync | Read the current Google entry, change only the managed fields, then update it (`PUT`) |
| Active, linked, deleted in Google by someone else | Create it again |
| Inactive, linked to Google | Delete the shared contact (`DELETE`) and clear the Google link |
| Inactive, never sent to Google | Skip; the local record stays in SQLite |
| Active, linked, no edits | Skip |

- Updates preserve the rest of the Google entry (phone numbers, notes, secondary emails, group memberships, photo links). The app fetches the entry fresh, changes name/title, the primary email and the department, and writes to the fresh edit link from that entry.
- A company name (`orgName`) that differs from the department is kept. Clearing the department removes `orgDepartment`; if the organization has nothing left, the whole organization element is removed.
- If Google returns 404/410 for a delete, the contact is already gone and the link is cleared.
- If Google rejects a delete because the stored edit link is stale (409 or 412), the app reloads the entry and retries the delete once with the fresh edit link.
- Sync sends up to **10 pending contacts per request**. The admin page continues with the next batch automatically and shows progress on the button. A completed run reports the totals for all batches.
- Failures are collected per contact and do not stop the rest of the run. A 401 sign-in failure stops the run. Failures stay pending so the next Sync retries them.
- Deleting local records: a record linked to Google cannot be deleted locally. Mark it inactive, run Sync to remove it from Google, then delete the local record if you no longer want it in SQLite.

### Import vs. Sync in one line

**Import** copies Google → SQLite. **Sync** copies your chosen SQLite changes → Google.

### CSV import and export

**Export CSV** downloads all rows in SQLite, active and inactive, as a UTF-8 file named `shared-contacts-YYYY-MM-DD.csv`. The header is:

`first_name,last_name,email,department,active`

The file uses a comma delimiter, RFC 4180 quoting, CRLF line endings, and `true`/`false` in the `active` column. It contains only the five editable contact fields. Google ids, sync state, and timestamps are not included.

**Import CSV** reads a CSV file up to 1 MiB and adds new contacts to SQLite. It uses the same columns and quoting rules. It accepts CRLF, LF, or CR line endings, an optional UTF-8 BOM, and blank lines. Header names are case-insensitive, so names like `First Name`, `E-mail`, `Dept`, and `Status` also work.

- Existing SQLite contacts are **never changed**.
- Rows whose email is already in SQLite, or appears more than once in the file, are skipped.
- Rows without a valid name and email, or with an unknown status value, are skipped with a reason.
- A blank or missing `active` value means active. Accepted values are `true`/`false`, `yes`/`no`, `1`/`0`, and `active`/`inactive`.
- New rows have no Google link. An active row becomes `pending_create` and goes to Google on the next Sync. An inactive row stays in SQLite only.
- The result dialog shows the Added and Skipped counts and up to the first 50 skipped rows.
- A missing header column or broken quoting returns `400`. A file over 1 MiB returns `413`.
- CSV import does not contact Google and does not use the shared import/sync lease.

### Scheduled sync

The local server runs a 15-minute timer (`setInterval` in `src/server.ts`). Scheduled sync is **off by default**.

- Turn it on or off with the **Scheduled sync** switch in the Automation card. Turning it on asks for confirmation because inactive contacts are also deleted in Google.
- When on, each cron run runs one Sync batch with the same rules described above and records the result under the switch: **Complete**, **Finished with issues**, or **Failed**, with a short summary. If more contacts remain, the message says how many stay pending for the next cron run.
- The card shows the **latest 5 scheduled runs**, newest first. Each row shows the status, time, and message, so repeated failures stay visible. A new run drops the oldest one. Setup errors and runs with failed contacts are saved too.
- Scheduled sync saves its position in SQLite (`sync_cursor`) after each batch. The next cron run continues from that point. After a pass reaches the end of the pending list, the cursor resets, so any contacts that failed are retried on the next pass.
- Turning the switch off stops later scheduled runs without a deploy. A run already in progress finishes. Pending changes stay in SQLite for a manual Sync.
- The trigger still fires while the switch is off, but the handler exits at once. It does not contact Google or change the last-run line.
- To stop the timer, turn the switch off or remove the timer in `src/server.ts`.
- Import, manual Sync, and scheduled Sync share a 10-minute lease in SQLite. They do not overlap. A manual Import or Sync while another run holds the lease returns `409`. The lease carries an owner token, so an old run cannot release a newer run's lease. A scheduled run checks the switch again after it takes the lease, so turning the switch off wins a close race.
- Each scheduled run handles one batch. A very large list takes several timer runs to finish. See [Practical limits](#practical-limits).

---

## Google setup

You need a Google Workspace super admin account and a Google Cloud project.

### 1. Turn on shared contacts and API access

1. In the Google Admin console, turn on **Contact sharing** so users see domain shared contacts. In current Admin console this is under **Directory → Directory settings → Sharing settings → Contact sharing** (choose domain profiles, domain shared contacts, or both).
2. Enable the Domain Shared Contacts API as described in [Google's overview](https://developers.google.com/workspace/admin/domain-shared-contacts/overview). The page links to [Control which apps access Google Workspace data](https://support.google.com/a/answer/60757). If your domain restricts API access, allow your OAuth client or the Contacts scope there.
3. The Google Workspace help page [Add shared external contacts to the Directory](https://knowledge.workspace.google.com/admin/users/add-shared-external-contacts-to-the-directory) lists the API limits: 200,000 external contacts or 40 MB.

### 2. Option A: OAuth refresh token (recommended)

Google's official docs for this legacy API use OAuth 2.0. This option avoids domain-wide delegation, where some tenants reject the old `https://www.google.com/m8/feeds` scope.

1. In [Google Cloud Console](https://console.cloud.google.com/), create or select a project.
2. Enable the **Contacts API** (or Domain Shared Contacts API if it is listed) for the project.
3. Configure the OAuth consent screen. **Internal** user type is recommended so the refresh token does not expire after seven days. Add the scope `https://www.google.com/m8/feeds`.
4. Create an OAuth client ID of type **Web application**. Add this authorized redirect URI: `http://127.0.0.1:53682/` for the refresh token helper.
5. Run the helper from this folder:

   ```bash
   GOOGLE_CLIENT_ID="..." GOOGLE_CLIENT_SECRET="..." npm run oauth:refresh-token
   ```

   PowerShell:

   ```powershell
   $env:GOOGLE_CLIENT_ID="..."; $env:GOOGLE_CLIENT_SECRET="..."; npm run oauth:refresh-token
   ```

6. Open the printed URL, sign in as a super admin, and approve the `https://www.google.com/m8/feeds` scope. The helper prints the refresh token in the terminal.
7. If Google does not return a refresh token, remove the app grant at <https://myaccount.google.com/permissions> and run the helper again. The helper is not needed at runtime.

### 3. Option B: service account with domain-wide delegation

Use this only if your Admin console accepts the legacy scope for delegation.

1. Create a service account in Google Cloud and download its JSON key.
2. In the Admin console, go to **Security → Access and data control → API controls → Domain-wide delegation**. Add the service account's client ID and this scope:
   `https://www.google.com/m8/feeds`
3. Set these secrets:

   | Secret | Value |
   | --- | --- |
   | `GOOGLE_SERVICE_ACCOUNT_EMAIL` | `client_email` from the JSON key |
   | `GOOGLE_PRIVATE_KEY` | `private_key` from the JSON key (PKCS#8, including the BEGIN/END lines) |
   | `GOOGLE_ADMIN_EMAIL` | Super admin to impersonate, e.g. `admin@example.com` |

If both OAuth and service account values are complete, the OAuth refresh token is used. If the Admin console refuses the `m8/feeds` scope for delegation, use Option A.

---

## Configuration

Requirements: Node.js 22.5 or later (the server uses the built-in `node:sqlite` module).

```bash
npm install
cp .dev.vars.example .dev.vars
# Edit .dev.vars with GOOGLE_DOMAIN and Google OAuth credentials.
npm run db:migrate
npm run dev
```

Open <http://127.0.0.1:8787>. The server creates `data/contacts.sqlite` and applies pending migrations from `migrations/` when it starts. `npm run db:migrate` does the same without starting the server.

- `DATABASE_PATH` changes the SQLite file path (default `data/contacts.sqlite`).
- `APP_PORT` changes the local port (default `8787`). The server listens on `127.0.0.1` only.
- Back up the database by copying `data/contacts.sqlite` while the server is stopped, or use **Export CSV**.

The local server and `npm run db:migrate` both read `.dev.vars` and then environment variables. Never commit `.dev.vars`. The dialog saves domain, OAuth client ID, client secret, and refresh token to the local database. Saved non-empty fields override `.dev.vars`; blank fields fall back to `.dev.vars`. The dialog also lists the steps to do in Google Cloud Console and in the app. When no Google configuration exists, the login screen shows a **Google setup** button so the first configuration can be saved before sign-in. After a configuration is saved, that button is hidden. After sign-in, the top bar shows **Google Settings** so the signed-in user can change the saved configuration. To remove the saved row and use only `.dev.vars`, delete the `google_settings` row with SQLite. The local admin account can always sign in, so a broken saved Google row does not block local sign-in.

| Setting | Required | Notes |
| --- | --- | --- |
| `GOOGLE_DOMAIN` | Yes | Workspace domain for contacts sync, e.g. `example.com` (no `https://`). |
| `GOOGLE_CLIENT_ID` | Option A | OAuth Web application client id for contacts sync. |
| `GOOGLE_CLIENT_SECRET` | Option A | OAuth client secret for contacts sync. |
| `GOOGLE_REFRESH_TOKEN` | Option A | Refresh token for a super admin with the `m8/feeds` scope. |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | Option B | Service account email. |
| `GOOGLE_PRIVATE_KEY` | Option B | PKCS#8 PEM private key. Literal `\n` sequences are accepted. |
| `GOOGLE_ADMIN_EMAIL` | Option B | Super admin email to impersonate. |

`GOOGLE_API_BASE_URL` and `GOOGLE_TOKEN_URL` exist only for the local mock in `dev/`. Leave them unset for real Google. If set, they must use `https`; plain `http` is allowed only for `localhost` or `127.0.0.1` so the local mock works.

---

## Local development

A `.dev.vars` file is included for local preview and is ignored by git. It points the app at a local Google mock, so no Google account is needed.

```bash
npm install
npm run db:migrate

# Terminal 1: local Google mock (http://127.0.0.1:8788)
npm run mock:google

# Terminal 2: local server + SQLite file (http://127.0.0.1:8787)
npm run dev
```

Open <http://127.0.0.1:8787> and sign in with the local admin account (`admin` / `password`; the app requires a new password on first sign-in). The mock provides the Google contacts API data and starts with an empty shared contact list. The checks load three sample contacts with the mock's `/__mock/seed` helper and split them over two feed pages, so pagination is exercised. Mock data is in memory and clears when the mock restarts.

- **Use real Google locally:** replace the `GOOGLE_*` values in `.dev.vars` with your real OAuth values and remove `GOOGLE_API_BASE_URL` and `GOOGLE_TOKEN_URL`. Restart `npm run dev`. Or sign in with the mock first, then click **Google Settings** and save the real values in the app. Contacts sync after that uses the saved values. You can remove the mock URL settings from `.dev.vars` only after saving the real values and when the saved values work.
- The mock is only a stand-in. Its Atom shapes match Google's documented examples, but it is not Google.
- **Test the scheduled handler locally:** the local server has a `/__scheduled` route for checks. Run `npm run scheduled-check` in another terminal. It signs in, triggers the handler at `/__scheduled`, and checks the on/off behavior against the mock. The real timer runs every 15 minutes while the server is running.

---

## Checks

```bash
npm run check
# typecheck + 92 unit tests: fresh mock starts with zero contacts, Google settings sign-in gate,
# local admin password hashing, default password hash and password rules, local SQLite adapter and
# migration runner, local config parsing and database path resolution, XML create/update, feed
# parsing and page cursors, Google settings and URL rules, delete conflict retry, validation and
# sync states, batched sync cursors, session hashing, scheduled summaries and run history, lease
# ownership, saved Google settings validation and env merge, public settings masking, CSV
# parsing/writing

# With npm run mock:google and npm run dev running:
npm run e2e
# 104 API checks: clean start with saved Google settings and admin account temporarily reset, local admin sign-in and required password change, signed-in password change with current-password confirmation, old-session invalidation, removed Google sign-in start route, private signed-out setup,
# Google settings sign-in gate, signed-out read/change blocked after saving, removed delete route, cross-origin settings writes,
# public-only settings response, invalid settings field errors, saving saved Google settings and removing the test row back
# to .dev.vars values, schedule
# on/off, batched import across pages, re-import, validation, add/edit, sync create/update/delete, preserved fields,
# 404 handling, stale edit link delete, local delete rules, batched sync with 12 contacts,
# CSV export/import checks, sign-out

# With npm run mock:google and npm run dev running, and Chrome or Edge installed:
npm run smoke
# 88 browser checks with Playwright: local admin sign-in with default admin and password, required first-login password change, signed-in password change with current-password confirmation, sign out refreshing the login screen, no Google sign-in button on the login page, first Google setup from the login screen with
# the button hidden after save and no Clear saved settings button,
# logged-in Google Settings dialog with no Clear saved settings button, import, add, edit, status toggle, sync,
# contact list columns (name, active status, sync status, edit only), active and sync status filters
# combined with search and one Clear action, tab counts that follow the search and sync filter and include a nonzero inactive count, sorting by first name and last name in both directions,
# contact search by name, email and department with clear, accent-insensitive name and department search in both directions,
# Scheduled sync confirmation, switch state and recent run rows, layout at 1280 px and 390 px without
# sideways scroll, console and page error checks, the Scheduled sync switch with Google settings
# missing (disabled and off when off, but an enabled schedule can be turned off), and the Google setup
# dialog (instructions, prefilled fields, invalid field errors with focus, save, reload, masked
# secrets and no Clear saved settings button).
# Set SMOKE_BROWSER_PATH to choose a browser executable, or SMOKE_HEADED=1 to watch the run.

# With npm run mock:google and npm run dev running:
npm run scheduled-check
# 32 scheduled handler checks: off does nothing, on syncs pending contacts,
# last-run summary is saved, turning it off stops later runs, a saved cursor resumes
# on the next cron run and resets when the pass finishes, a scheduled run updates
# an edited linked contact and deletes an inactive linked contact in Google,
# recent runs are saved, repeated failed runs fill the history, and only the
# latest 5 runs stay stored
```

The E2E, smoke, and scheduled checks temporarily clear the saved Google settings row, back up and reset the local admin account row, clean local rows through the API, and reset the mock before they run. They then load the sample contacts with `/__mock/seed`, and restore the original saved settings and admin account when they finish, so they can be repeated. The smoke check also cleans up after itself.

---

## API routes

All routes except `/api/session`, `/api/auth/local/login`, `/api/logout`, and first-time Google settings need the session cookie. While the local admin account still has the default password, every app API except `/api/session` and `/api/auth/local/change-password` returns `403` with `code: "password_change_required"`. `/api/settings/google` also allows a signed-out `GET` or `PUT` only while no Google configuration exists (no saved settings row and no working Google configuration from `.dev.vars`). `POST`, `PUT`, `PATCH`, and `DELETE` reject a different `Origin`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/session` | Sign-in state, whether the admin must change the default password (`mustChangePassword`), whether Google setup is configured (`setupConfigured`), and whether a saved settings row exists (`setupSaved`). Google setup details are included only after sign-in (no secrets returned) |
| `POST` | `/api/auth/local/login` | Sign in with `{ "username", "password" }` for the local admin account and set the session cookie. Failed attempts are throttled |
| `POST` | `/api/auth/local/change-password` | Change the local admin password while signed in. The required first change sends `{ "new_password" }`. Later changes send `{ "current_password", "new_password" }` and reject a wrong current password. Clears the required-change flag, invalidates all sessions and sets a new session cookie |
| `POST` | `/api/logout` | Delete the session and clear the cookie |
| `GET` | `/api/contacts` | List all local contacts with `sync_state` |
| `POST` | `/api/contacts` | Add a local contact |
| `PUT` | `/api/contacts/:id` | Edit fields and/or status |
| `PATCH` | `/api/contacts/:id/status` | Set `{ "active": true \| false }` |
| `DELETE` | `/api/contacts/:id` | Delete a local record that has no Google link |
| `GET` | `/api/schedule` | Read the scheduled sync switch, last-run info, and `runs` (newest first, up to 5) |
| `PUT` | `/api/schedule` | Set `{ "enabled": true \| false }` for scheduled sync and return the schedule state |
| `GET` | `/api/settings/google` | Read public Google settings (domain, client ID, secret-present flags) and setup status; secrets are never returned. Allowed without a session only while no Google configuration exists |
| `PUT` | `/api/settings/google` | Validate and save `{ "domain", "client_id", "client_secret", "refresh_token" }` to SQLite. Blank secret fields keep the saved value. Allowed without a session only while no Google configuration exists |
| `POST` | `/api/import` | Read one Google feed page and upsert it into SQLite as active. Optional body `{ "page_url": "..." }` continues from `next_page_url` |
| `POST` | `/api/sync` | Sync one batch of up to 10 pending contacts. Optional body `{ "after_id": 123 }` continues from `next_after_id` |
| `GET` | `/api/csv/export` | Download all SQLite contacts as a CSV file |
| `POST` | `/api/csv/import` | Add new contacts from a raw CSV body (`text/csv`, up to 1 MiB) |

`/api/import` and `/api/sync` return `409` when another import or sync holds the shared lease. The lease is taken and released for each batch request. CSV import does not contact Google or take the lease.

Import and sync summaries include cursor fields. Import returns `has_more` and `next_page_url`; sync returns `processed`, `has_more`, `next_after_id`, and `remaining`. Send the cursor in the next request body to continue. With no body, each route starts from the beginning. The admin UI repeats these calls until `has_more` is false.

### SQLite schema

The local SQLite file is `data/contacts.sqlite` by default. The server runs pending files in `migrations/` in file name order and records them in `_migrations`. Run `npm run db:migrate` to apply them without starting the server.

`migrations/0001_init.sql` creates:

- `contacts`: `first_name`, `last_name`, `email` (unique, case-insensitive), `department`, `active` (1/0), Google link columns, `google_synced_at`, `created_at`, `updated_at`.
- `sessions`: hash of the session token, expiry timestamp, creation time.

`migrations/0002_login_throttle.sql` creates `login_attempts` for local sign-in throttling. Local sign-in is blocked for 15 minutes after 10 failed attempts in 15 minutes.

`migrations/0003_scheduled_sync.sql` creates the single-row table:

- `scheduled_sync`: `enabled` (1/0, default 0), `last_run_at`, `last_status`, `last_message`, and `running_until` for the shared Google operation lease.

`migrations/0004_sync_batch_cursor.sql` adds:

- `scheduled_sync.sync_cursor`: the last processed contact id for the current scheduled batch pass. `0` starts a new pass.

`migrations/0005_scheduled_sync_runs.sql` creates:

- `scheduled_sync_runs`: `run_at`, `status`, `message` for recent scheduled runs. The app keeps the latest 5 by id. The migration copies the existing last run into this table.

`migrations/0006_google_lock_owner.sql` adds:

- `scheduled_sync.running_token`: owner token for the shared lease. Only the holder can release it.

`migrations/0007_google_settings.sql` creates the single-row table:

- `google_settings`: `domain`, `client_id`, `client_secret`, `refresh_token`, `updated_at`. Saved non-empty fields override `.dev.vars` for contacts sync and scheduled sync. The migration keeps a legacy `allowed_emails` column, but the app does not use it.

`migrations/0008_admin_account.sql` creates the single-row table:

- `admin_account`: `username`, `password_hash`, `must_change_password` (1 until the first password change), `updated_at`. It seeds the default `admin` / `password` account with `must_change_password = 1`.

`sync_state` is computed: `synced`, `pending_create`, `pending_update`, `pending_delete`, or `none`.

### Practical limits

Work is split into batches so each request and timer run stays small.

- **Import:** one request reads one feed page (`max-results=100`) plus the Google token request. The admin page follows the returned page cursor until the feed ends.
- **Manual Sync:** one request handles up to 10 pending contacts. A create uses 1 Google request, an update uses 2 (or 4 with one conflict retry), and a delete uses 1 (or 3 with a stale-link retry). The admin page follows the cursor until no pending contacts remain after it.
- **Scheduled Sync:** one timer run handles one batch of up to 10 contacts. The saved `sync_cursor` lets the next run continue. A large list can take several 15-minute runs. Failed contacts stay pending and are retried on the next pass after the cursor resets.

SQLite writes and successful Google links are saved after each contact, so a stopped run does not lose completed work.

---

## Security notes

- Local admin sign-in stores only a PBKDF2-SHA256 password hash with a random salt in SQLite. The default `admin` / `password` account must change its password on first sign-in. Until then, app APIs return `403` (`password_change_required`) and Google setup details are hidden from the session. New passwords need at least 8 characters and cannot be `password` or the user name. The first change needs only a new password. After that, the signed-in admin can use **Change password** in the top bar, which requires the current password. Each password change invalidates all existing sessions and sets a new session cookie. After 10 failed sign-in attempts in 15 minutes, sign-in is blocked for 15 minutes for the admin account.
- Sessions are random 256-bit tokens. Only a SHA-256 hash is stored in SQLite. The cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` when served over HTTPS. Sessions last seven days. Sign out deletes the session row.
- State-changing requests with a foreign `Origin` are rejected. All user data in the page is HTML-escaped.
- The page and API responses send a strict `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and a minimal `Permissions-Policy`. The page uses no inline scripts or inline styles. All requests pass through the app handler so static files get these headers too.
- Request bodies are capped at 64 KiB while they are read. CSV import is capped at 1 MiB.
- Signed-out visitors see only whether Google setup is configured and whether a saved settings row exists. They do not see secrets or auth details. While first-time Google setup is open (no saved row and no working Google configuration), signed-out `GET` and `PUT /api/settings/google` return the public setup fields and save first setup; this includes non-secret `.dev.vars` values when present. A foreign `Origin` is rejected.
- Google API responses for feed pages, entries and edit links are only followed on `https://www.google.com` or the configured API base URL.
- The server listens on `127.0.0.1` only. If you expose it through a reverse proxy, add SSO or another access layer there.
- The OAuth client secret and refresh token saved with **Google setup** / **Google Settings** are stored as plain text in the local SQLite file. Restrict access to the SQLite file and its backups. The API and page never return these values; the dialog shows only whether each secret is saved. Leave the secret fields blank to keep the saved values when you edit other fields.
- Never commit `.dev.vars`, `data/`, or real secrets. Restrict access to the SQLite file on disk.
- The Google error text shown in the UI is trimmed to a short reason; tokens and client secrets are never returned.

---

## Verification status

Verified locally:

- `npm run check`: typecheck and 92 unit tests pass. They cover local admin password hashing, the default password hash in the migration and password rules, auth checks, SQLite adapter and migrations, config, contacts and sync, CSV, settings, schedule and lease behavior, and the empty mock start.
- `npm run e2e` against the local SQLite server and mock: 104 API checks pass. They cover local admin sign-in, wrong-password rejection, required first password change, hidden setup details before the change, password rules, session rotation and old-session invalidation, signed-in password change with current-password confirmation, removed Google sign-in route, signed-out guards, Google settings, schedule, batched import and sync, delete retry rules, and CSV import/export.
- `npm run smoke` in headless Chrome through Playwright: 88 browser checks pass on repeated runs. They cover local admin sign-in with `admin` / `password`, the required first-login password change, signed-in password change with current-password confirmation, wrong and short password errors, no Google sign-in button on the login page, login-screen Google setup, the Google Settings dialog with no Clear saved settings button, tab counts following sync, search and status changes (including inactive 1), contact filters, accent-insensitive name and department search in both directions, sort, add/edit/status/sync, CSV and schedule flows, layout at 1280 px and 390 px, console errors, and the temporary no-Google server check.
- `npm run scheduled-check` against the local SQLite server and mock: 32 checks pass on repeated runs. They cover the off/on switch, batched sync and cursor resume, recent run history and its 5-run limit, and failed-contact retries.
- Lease check with curl: while `running_until` was held in SQLite, `POST /api/sync` returned `409`, a scheduled run skipped, and both worked again after the lease cleared.
- Preview switch check: the Scheduled sync card opens a confirmation, turns On, shows the saved last-run summary after a scheduled run, and turns Off again. The desktop and 390 px layouts have no sideways scroll.
- Preview run history check: the Scheduled sync card showed the 5 latest runs newest first: 3 **Finished with issues** rows with the failed-contact message, then 2 **Complete** rows with their batch messages. The card has no sideways scroll at 1280 px or 390 px, and the console has no errors.
- Preview batch check: Import from Google sent 2 `POST /api/import` calls and showed 3 added; Sync to Google with 12 pending contacts sent 2 `POST /api/sync` calls and showed 12 added with 3 unchanged. The page updated to pending 0, and the test contacts were removed afterward.
- `curl` header checks: the page, static assets, conditional `304` asset responses and API replies include the security headers.
- CSV endpoint checks with curl: a file over 1 MiB got `413` with the size message, and an unclosed quoted value got `400`.
- Preview CSV check: the Import CSV confirmation and result dialog (2 added, 1 skipped with row 4 and the duplicate reason), the table states for active and inactive imported rows, the Export CSV toast and file contents, and no sideways scroll at 1280 px or 390 px. The file chooser was driven with a synthetic File and change event, so the real OS file picker and the saved download file were not exercised.
- Browser UI flows in the local preview, triggered with DOM clicks and form submits: local admin sign-in and change-password dialog, import, add, edit, client validation, status toggle, sync confirmation, sync result and the dashboard layout. The Preview panel did not accept simulated mouse or key input, so real pointer clicks were not exercised there.

Not verified here (needs your accounts):

- A live Google Workspace tenant, including the real feed, Google contacts OAuth consent, and whether your Admin console accepts the scope.
- The OAuth helper against real Google (it is a one-time local sign-in tool).
- The 15-minute timer firing on its own schedule. The handler was triggered directly through `/__scheduled` and the mock.
