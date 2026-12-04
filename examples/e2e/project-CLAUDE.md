# Demo Orders — browser testing instructions

Use the `browser-testing` skill for all browser testing in this project. The browser-testing MCP
server is already running; if its tools are unavailable, stop and tell me.

## Application and environments

| Environment | Base URL | Purpose | Mutations allowed |
| --- | --- | --- | --- |
| local | http://127.0.0.1:47950 | demo application | yes |

## Authentication procedure

- I sign in manually in the visible Chrome window; never type, request or store credentials.
- If a session shows the "Sign in" page, tell me which session to sign in and stop until I confirm.
- Verify the signed-in user ("Signed in as tester") before changing data.

## Roles, sessions and profiles

| Session ID | Profile ID | Role | Test account (display name only) | Can do |
| --- | --- | --- | --- | --- |
| tester | tester | Order clerk | tester | create and cancel orders |

- Maximum simultaneous sessions: 1.

## Business rules

- Quantity is a whole number from 1 to 99.
- Only open orders can be cancelled; cancelling cannot be undone.

## Test data conventions

- Name items you create `QA-<case>` (for example `QA-boundary-99`).
- Cancel only orders you created in this run, except ORD-1002, which may be used for the
  confirmation tests.
- The demo application has no delete; record created orders as remaining test data in cleanup.

## Permitted and prohibited operations

- Permitted: creating orders, cancelling orders you created and ORD-1002.
- Prohibited: signing out, cancelling ORD-1001 or ORD-1003.

## Evidence and reporting

- Screenshot each failed check and the final state of each case.
- Record expected and observed values for every check.
- At the end call `test_run_finish` and `test_run_report` and tell me the report path.
