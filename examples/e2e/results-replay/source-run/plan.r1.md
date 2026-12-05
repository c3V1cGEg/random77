# Test plan

Suite: Demo Orders – approval workflow
Task / acceptance criteria: user request (TC-01) + CLAUDE.md business rules
Environment and authorized scope: local, http://127.0.0.1:47950 (mutations allowed)
Mode: interactive
Roles and sessions: requester → profile `requester` / session `requester`; approver → profile `approver` / session `approver`
Strategies: happy-path (core flow), multi-user (cross-role handoff). Deferred: negative/reject flow, permissions beyond the button check, boundary quantities — not requested.
Key risks and prerequisites: manual sign-in by the human in both windows (checkpoints); identity verified ("Signed in as …") before mutations; order located only by captured ID, never by row position.

| Case ID | Strategy | Preconditions / data | Action summary | Expected observable result | Priority |
|---|---|---|---|---|---|
| TC-01 | happy-path, multi-user | Both sessions signed in; item `QA-TC01-<unique>` (generated), quantity 2 (fixed) | 1) Requester creates order, capture its ID as `orderId`. 2) Approver locates row by `orderId`, clicks Approve. 3) Requester reloads/locates same `orderId`. | 1) Row status "Pending approval"; no Approve/Reject buttons in requester's row. 2) Row status "Approved". 3) Requester's row shows "Approved". | High |

Cleanup and safety constraints: no delete exists — record created order as remaining test data. Do not touch ORD-1001..ORD-1003; no sign-out.
Excluded coverage: rejection, cancel, invalid quantities, concurrency.
Evidence plan: screenshots of final state per step/session and of any failed check; expected vs observed recorded for each assertion.
