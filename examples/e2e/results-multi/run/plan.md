# Test plan

Suite: Demo Orders — approval workflow
Task / acceptance criteria: user request (AC1–AC3)
Environment and authorized scope: local, http://127.0.0.1:47950 (mutations allowed)
Mode: interactive
Roles and sessions: Requester → session `requester` / profile `requester`; Approver → session `approver` / profile `approver`. Both open simultaneously for the whole run.
Strategies: happy-path (approve flow), multi-user (requester → approver → requester handoffs), negative (prompt cancel, empty reason), permissions (requester has no Approve/Reject). Deferred: boundary, combinatorial, exploratory, regression — not requested.
Key risks and prerequisites: manual sign-in by the human in both windows; identity ("Signed in as requester"/"Signed in as approver") verified before mutations; stale data in the other session (refresh/navigate before asserting); reject reason probably via browser prompt() dialog — handled only via browser_handle_dialog.

| Case ID | Strategy | Preconditions / data | Action summary | Expected observable result | Priority |
|---|---|---|---|---|---|
| TC-01 | happy-path, permissions | requester signed in; new order `QA-approve` | Requester creates `QA-approve`; capture its order ID | Order listed with status "Pending approval"; no Approve/Reject buttons visible in requester session | High |
| TC-02 | multi-user, happy-path | TC-01 order; approver signed in | Approver finds the same order ID; checks Approve and Reject are visible; clicks Approve; requester reloads | Approver: status "Approved"; requester: same order shows "Approved" | High |
| TC-03 | permissions, multi-user | requester creates `QA-reject`; capture ID | Requester checks no Approve/Reject; approver checks Approve/Reject visible on it | Requester: "Pending approval", no buttons; approver: both buttons visible | High |
| TC-04 | negative | `QA-reject` pending | Approver clicks Reject; prompt appears; dismiss (Cancel) | Prompt asks for a reason; after cancel the order stays "Pending approval" (both sessions) | High |
| TC-05 | negative | `QA-reject` pending | Approver clicks Reject; accept prompt with empty reason | Order NOT rejected; stays "Pending approval" (both sessions); validation message if shown is recorded | High |
| TC-06 | multi-user, happy-path | `QA-reject` pending | Approver clicks Reject; accept prompt with reason `QA reason: rejected by test run`; requester reloads | Approver: "Rejected"; requester: "Rejected" and the reason text visible | High |

Cleanup and safety constraints: no delete exists — `QA-approve` and `QA-reject` remain as test data and are recorded in a cleanup event. Never sign out; never cancel/change ORD-1001–ORD-1003; approve/reject only orders created in this run; never act as one role in the other role's session.
Excluded coverage and assumptions: requester cancel of own open order, whitespace-only reasons, concurrent conflicting actions, other roles. If TC-05 accidentally rejects the order (defect), TC-06 will use a fresh `QA-reject-2` order.
Evidence plan: screenshot the final state of each case in the session showing it; screenshot every failed check; record expected vs observed for each assertion.
