# <Project name> — browser testing instructions

<!--
Template for the tested project's CLAUDE.md (Layer 3: project and environment configuration).
Copy it into the root of the project you test, replace every <placeholder>, and delete the sections
that do not apply. Keep generic testing methodology out of this file: it lives in the installed
browser-testing skill. Never put passwords, tokens, MFA secrets or session cookies here.
-->

Use the `browser-testing` skill for all browser testing in this project. The browser-testing MCP
server must already be running; if its tools are unavailable, stop and tell me instead of trying to
start it.

## Application and environments

| Environment | Base URL | Purpose | Mutations allowed |
| --- | --- | --- | --- |
| local | http://localhost:3000 | developer machine | yes |
| test | https://test.<app>.example | shared test environment, reset nightly | yes, test data only |
| staging | https://staging.<app>.example | release candidate | read-only unless I say otherwise |
| production | https://<app>.example | live | never — do not open |

- Default environment when the task does not name one: `test`.
- Record the environment in `test_run_start` (`environment`).
- Allowed domains are enforced by the server configuration (`policy.allowedDomains`); keep this
  table and `browser-testing.config.json` in sync.

## Authentication procedure

- Sign-in uses <SSO provider / username+password / MFA>. Choose one and delete the other:
  - I sign in manually in the visible Chrome window; you do not type credentials.
  - You sign in with the test account <account>; the password is <where to get it>. Never write it
    into notes, events or reports.
- After `browser_open`, if the page shows the login screen, pause the run, tell me which session and
  role to sign in, then wait with `test_run_wait_for_resume`.
- Before any role-sensitive step, verify the signed-in account from the page (for example the user
  menu shows `<display name>`), not from the session name.
- Session expiry looks like: <redirect to /login, banner "Your session has expired", HTTP 401 toast>.
  When it happens, stop, report it, and wait for me to sign in again.

## Roles, sessions and profiles

| Session ID | Profile ID | Role | Test account (display name only) | Can do |
| --- | --- | --- | --- | --- |
| requester | requester | Requester | <Test Requester> | create and submit requests |
| approver | approver | Approver | <Test Approver> | approve or reject requests in their team |
| admin | admin | Administrator | <Test Admin> | manage users and settings |

- Maximum simultaneous sessions: <3> (server: `browser.maxSessions`).
- Always pass `sessionId` explicitly; one session per role, never share a session between roles.

## Business rules

- <Requests above 5 000 EUR need a second approval.>
- <A requester cannot approve their own request.>
- <Amounts are rounded to 2 decimals; the currency follows the user's company.>

## Test data conventions

- Prefix everything you create with `QA-<run date>-` (for example `QA-2026-12-04-request-01`) so it
  is easy to find and clean up.
- Reusable fixtures: <customer "QA Customer Ltd", product SKU "QA-0001">. Do not modify them.
- Upload files only from `test-data/uploads` (server: `policy.uploadDir`).
- Clean up what you created at the end of the run and record it with `test_run_event`
  (`type: "cleanup"`). If cleanup is not possible, say what remains.

## Permitted and prohibited operations

Permitted:

- Creating, editing and deleting records that you created in this run (`QA-` prefix).
- <Submitting requests and approving them with the approver session.>

Prohibited — stop and ask first:

- Anything on production.
- Deleting or changing records you did not create, bulk operations, imports and exports.
- Changing users, roles, permissions or global settings.
- Sending real e-mails, payments or notifications to people outside <test mailbox domain>.

## Evidence and reporting

- Screenshot every failed check and the final state of each case; name screenshots after the case.
- Record expected and observed values for every check.
- A failure is final for the case; retest only as a new case that references the original.
- At the end, call `test_run_finish` and `test_run_report`, then give me the report path, the
  defects and anything planned but not executed.
- Report language: <English>.

## Known limitations

- <The export button opens a native file dialog that cannot be automated; skip and record it.>
