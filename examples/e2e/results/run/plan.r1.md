# Test plan – Demo Orders order management

Environment: local, http://127.0.0.1:47950 (mutations allowed)
Mode: interactive (awaiting approval)
Session / role: `tester` session, profile `tester`, Order clerk. Manual sign-in by the human; verify "Signed in as tester" before any mutation.
Strategies: happy path (core flow), boundary (quantity 0/1/99/100), negative (rejection + no record created), functional UI (list shows created/updated values).

## Cases

| Case | Strategy | Data | Action | Expected observable result |
|---|---|---|---|---|
| TC-01 | happy-path | item `QA-happy-path`, qty 5 | Create order | Order created; appears in list with item QA-happy-path, qty 5, status Open; new order ID captured |
| TC-02 | boundary/negative | item `QA-boundary-0`, qty 0 | Create order | Rejected with error message; no QA-boundary-0 order in list; order count unchanged |
| TC-03 | boundary | item `QA-boundary-1`, qty 1 | Create order | Accepted; listed with qty 1, status Open |
| TC-04 | boundary | item `QA-boundary-99`, qty 99 | Create order | Accepted; listed with qty 99, status Open |
| TC-05 | boundary/negative | item `QA-boundary-100`, qty 100 | Create order | Rejected with error message; no QA-boundary-100 order; count unchanged |
| TC-06 | happy-path (AC2 dismiss) | ORD-1002 (must be Open) | Click Cancel, dismiss confirmation | Confirmation dialog shown; after dismiss ORD-1002 remains Open |
| TC-07 | happy-path (AC2 confirm) | Order created in TC-01 (Open) | Click Cancel, accept confirmation | Confirmation dialog shown; status becomes Cancelled; other orders unchanged |

## Safety and data
- Never cancel ORD-1001 / ORD-1003; never sign out; no credentials handled.
- TC-07 uses our own TC-01 order so the shared ORD-1002 fixture is not irreversibly cancelled (ORD-1002 only used for the non-destructive dismiss path).
- Cleanup: no delete exists; QA-happy-path (Cancelled), QA-boundary-1, QA-boundary-99 recorded as remaining test data (plus any order created by a rejected-input defect).

## Exclusions / assumptions
- Not covered unless added: missing item, non-integer quantity (e.g. 2.5), negative/non-numeric quantity, cancelling an already-cancelled order, persistence after reload beyond list check, multi-user.
- If confirmation is a native browser dialog it is handled via dialog handling; if in-page modal, via its buttons.

## Evidence
Screenshot each failed check and the final state of each case; expected vs observed recorded for every check.