# Demo Orders — browser testing instructions

Use the `browser-testing` skill for all browser testing in this project. The browser-testing MCP
server is already running; if its tools are unavailable, stop and tell me.

## Application and environments

| Environment | Base URL | Purpose | Mutations allowed |
| --- | --- | --- | --- |
| local | http://127.0.0.1:47950 | demo application | yes |

## Authentication procedure

- I sign in manually in each visible Chrome window; never type, request or store credentials.
- If a session shows the "Sign in" page, tell me which session to sign in and stop until I confirm.
- Verify the signed-in user ("Signed in as requester" / "Signed in as approver") in each session
  before changing data as that role, and again after any restart or pause.

## Roles, sessions and profiles

| Session ID | Profile ID | Role | Test account (display name only) | Can do |
| --- | --- | --- | --- | --- |
| requester | requester | Requester | requester | create orders, cancel own open orders |
| approver | approver | Approver | approver | approve or reject pending orders |

- Maximum simultaneous sessions: 2. Keep both open for the whole run.
- Always pass the session explicitly; never act as one role in the other role's session.

## Business rules

- Orders created by the requester start as "Pending approval".
- Only the approver can approve or reject. Rejecting requires a non-empty reason.

## Test data conventions

- Name items you create `QA-<case>-<something unique>`, and mark the item name as a generated input
  (`input {kind:'generated', rule:'text'}`), so a replay creates a new order each time.
- Approve or reject only orders you created in this run.
- The demo application has no delete; record created orders as remaining test data in cleanup.

## Permitted and prohibited operations

- Permitted: creating orders as requester, approving or rejecting them as approver.
- Prohibited: signing out, cancelling or changing ORD-1001 to ORD-1003.

## Recording for replay

This run is turned into a replay scenario afterwards. Follow the skill's "Recording for replay":
capture the ID of each order you create with `browser_capture` and find the order by that ID in both
sessions (never by row position), and prefer labels, roles with names and test IDs as targets.

## Evidence and reporting

- Screenshot each failed check and the final state of each case, in the session that shows it.
- Record expected and observed values for every check.
- At the end call `test_run_finish` and `test_run_report` and tell me the report path.
