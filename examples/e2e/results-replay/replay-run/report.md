# Test report: Replay: TC-01 order approval handoff

Generated 2026-12-05T13:50:34.458Z from the recorded run events #1–#34; no test steps were re-executed.

| | |
|---|---|
| Suite | Demo Orders – approval workflow (`s_u8hlxibu`) |
| Run | `r_vnws279a` |
| Task | Replay of scenario sc_06wvdnqo revision 2 (recorded in run r_1gi6neo8) |
| Environment | not recorded |
| Skill version | not recorded |
| Mode | replay |
| Plan | revision 1 (approved, approved revision 1) |
| Status | completed |
| Started / ended | 2026-12-05T13:50:31.411Z / 2026-12-05T13:50:34.008Z |
| Outcome | replay of scenario sc_06wvdnqo revision 2 finished |
| Strategies | not recorded |

## Summary

**2 passed, 0 failed, 0 blocked, 0 skipped, 0 not run** (2 cases, 0 defect(s) or failed assertion(s)).

Browser sessions:

- `requester`: profile `requester`, role requester
- `approver`: profile `approver`, role approver

## Replay

| | |
|---|---|
| Scenario | TC-01 order approval handoff (`sc_06wvdnqo`) |
| Revision | r2 (sha256 `8e56b1020865…`) |
| Source run | `r_1gi6neo8` |
| Environment | http://127.0.0.1:47950 — local http://127.0.0.1:47950 |
| Roles | requester → profile requester, approver → profile approver |
| Parameters | none |
| Captured variables | orderId (values not shown) |

### Steps as executed

| Case | Step | Role | Operation | Locator | Status | Expected | Observed | Evidence |
|---|---|---|---|---|---|---|---|---|
| setup | s7 | requester | checkpoint {"instruction":"Human signs in as requester in the requester window","expectedState":"Page shows \"Signed in as requester\""} |  | passed | Page shows "Signed in as requester" |  |  (#7, #8, #9, #10) |
| setup | s8 | approver | checkpoint {"instruction":"Human signs in as approver in the approver window","expectedState":"Page shows \"Signed in as approver\""} |  | passed | Page shows "Signed in as approver" |  |  (#11, #12, #13, #14) |
| TC-01 | s21 | requester | assert {"check":"text","expected":{"literal":"Signed in as requester"}} | {"text":"Signed in as"} | OK | text "Signed in as" text "Signed in as requester" |  |  (#17) |
| TC-01 | s22 | approver | assert {"check":"text","expected":{"literal":"Signed in as approver"}} | {"text":"Signed in as"} | OK | text "Signed in as" text "Signed in as approver" |  |  (#18) |
| TC-01 | s23 | requester | click | {"role":"link","name":"New order"} | OK |  |  |  (#19) |
| TC-01 | s25 | requester | fill {"value":{"generate":{"kind":"text"}}} | {"label":"Item"} | OK |  |  |  (#20) |
| TC-01 | s26 | requester | fill {"value":{"literal":"2"}} | {"label":"Quantity"} | OK |  |  |  (#21) |
| TC-01 | s27 | requester | click | {"role":"button","name":"Create order"} | OK |  |  |  (#22) |
| TC-01 | s29 | requester | capture {"name":"orderId","source":"text","pattern":"Order (ORD-\\d+) created","type":"id"} | {"role":"status"} | OK |  |  |  (#23) |
| TC-01 | s30 | requester | assert {"check":"visible"} | {"role":"cell","name":"Pending approval","exact":true,"within":{"role":"row","hasText":{"var":"orderId"}}}<br>_resolved: {"role":"cell","name":"Pending approval","exact":true,"within":{"role":"row","hasText":"ORD-1005"}}_ | OK | cell "Pending approval" in row with "ORD-1005" visible |  |  (#24) |
| TC-01 | s31 | requester | assert {"check":"count","expected":0} | {"role":"button","name":"Approve","within":{"role":"row","hasText":{"var":"orderId"}}}<br>_resolved: {"role":"button","name":"Approve","within":{"role":"row","hasText":"ORD-1005"}}_ | OK | button "Approve" in row with "ORD-1005" count 0 |  |  (#25) |
| TC-01 | s32 | requester | assert {"check":"count","expected":0} | {"role":"button","name":"Reject","within":{"role":"row","hasText":{"var":"orderId"}}}<br>_resolved: {"role":"button","name":"Reject","within":{"role":"row","hasText":"ORD-1005"}}_ | OK | button "Reject" in row with "ORD-1005" count 0 |  |  (#26) |
| TC-01 | s35 | approver | navigate {"url":{"literal":"http://127.0.0.1:47950/orders"}} |  | OK |  |  |  (#27) |
| TC-01 | s37 | approver | assert {"check":"text","expected":{"literal":"Signed in as approver"}} | {"text":"Signed in as"} | OK | text "Signed in as" text "Signed in as approver" |  |  (#28) |
| TC-01 | s38 | approver | click | {"role":"button","name":"Approve","within":{"role":"row","hasText":{"var":"orderId"}}}<br>_resolved: {"role":"button","name":"Approve","within":{"role":"row","hasText":"ORD-1005"}}_ | OK |  |  |  (#29) |
| TC-01 | s39 | approver | assert {"check":"visible"} | {"role":"cell","name":"Approved","exact":true,"within":{"role":"row","hasText":{"var":"orderId"}}}<br>_resolved: {"role":"cell","name":"Approved","exact":true,"within":{"role":"row","hasText":"ORD-1005"}}_ | OK | cell "Approved" in row with "ORD-1005" visible |  |  (#30) |
| TC-01 | s43 | requester | navigate {"url":{"literal":"http://127.0.0.1:47950/orders"}} |  | OK |  |  |  (#31) |
| TC-01 | s44 | requester | assert {"check":"visible"} | {"role":"cell","name":"Approved","exact":true,"within":{"role":"row","hasText":{"var":"orderId"}}}<br>_resolved: {"role":"cell","name":"Approved","exact":true,"within":{"role":"row","hasText":"ORD-1005"}}_ | OK | cell "Approved" in row with "ORD-1005" visible |  |  (#32) |

### Generated test data

Generator v1, seed `vuQ4hpOH3xwMO74i`, clock 2026-12-05T13:50:31.411Z, namespace `fo2l44`. The same seed and clock generate the same values; values are shown redacted.

- s25 text: Te••••••••••

### Checkpoints

- setup/s7 **passed**: Human signs in as requester in the requester window (expected: Page shows "Signed in as requester") — human note: Checked the window: done. (#7, #8, #10)
- setup/s8 **passed**: Human signs in as approver in the approver window (expected: Page shows "Signed in as approver") — human note: Checked the window: done. (#11, #12, #14)

### Replay cleanup

Policy: none.

## Cases

| Case ID | Title | Expected | Observed | Result | Evidence |
|---|---|---|---|---|---|
| setup | Setup |  |  | PASS<br>_requester (requester), approver (approver)_ |  |
| TC-01 | Requester's order is approved by the approver | cell "Approved" in row with "ORD-1005" visible |  | PASS<br>_requester (requester), approver (approver)_ |  |

## Actual execution timeline

- #1 2026-12-05T13:50:31.420Z **replay** run.started: run "Replay: TC-01 order approval handoff" started in suite "Demo Orders – approval workflow"
- #2 2026-12-05T13:50:31.422Z **replay** run.attached: replay engine holds the run
- #3 2026-12-05T13:50:31.426Z **replay** plan.revised [approved]: plan from scenario sc_06wvdnqo revision 2 (2 cases) — [plan.r1.md](<plan.r1.md>)
- #4 2026-12-05T13:50:31.434Z **replay** session.opened [OK] (session requester, role requester): open session requester (profile requester) reused: OK
- #5 2026-12-05T13:50:31.438Z **replay** session.opened [OK] (session approver, role approver): open session approver (profile approver) reused: OK
- #6 2026-12-05T13:50:31.440Z **replay** case.started (setup): case setup started: Setup
- #7 2026-12-05T13:50:31.445Z **replay** checkpoint [waiting] (setup, session requester, role requester): waiting for the human (requester): Human signs in as requester in the requester window — expected: Page shows "Signed in as requester"; observed: —
- #8 2026-12-05T13:50:32.451Z **human** intervention [confirmed] (setup, session requester, role requester): checkpoint s7: Checked the window: done.
- #9 2026-12-05T13:50:32.459Z **replay** observation [OK] (setup, session requester, role requester, page p1): snapshot requester/p1: OK
- #10 2026-12-05T13:50:32.460Z **replay** checkpoint [passed] (setup, session requester, role requester): checkpoint s7 confirmed
- #11 2026-12-05T13:50:32.464Z **replay** checkpoint [waiting] (setup, session approver, role approver): waiting for the human (approver): Human signs in as approver in the approver window — expected: Page shows "Signed in as approver"; observed: —
- #12 2026-12-05T13:50:33.456Z **human** intervention [confirmed] (setup, session approver, role approver): checkpoint s8: Checked the window: done.
- #13 2026-12-05T13:50:33.463Z **replay** observation [OK] (setup, session approver, role approver, page p1): snapshot approver/p1: OK
- #14 2026-12-05T13:50:33.464Z **replay** checkpoint [passed] (setup, session approver, role approver): checkpoint s8 confirmed
- #15 2026-12-05T13:50:33.467Z **replay** case.result [PASS] (setup): case setup: PASS
- #16 2026-12-05T13:50:33.469Z **replay** case.started (TC-01): case TC-01 started: Requester's order is approved by the approver
- #17 2026-12-05T13:50:33.475Z **replay** assertion [OK] (TC-01, session requester, role requester, page p1): assert text "Signed in as" text "Signed in as requester" [requester/p1]: OK — expected: text "Signed in as" text "Signed in as requester"; observed: —
- #18 2026-12-05T13:50:33.483Z **replay** assertion [OK] (TC-01, session approver, role approver, page p1): assert text "Signed in as" text "Signed in as approver" [approver/p1]: OK — expected: text "Signed in as" text "Signed in as approver"; observed: —
- #19 2026-12-05T13:50:33.527Z **replay** action [OK] (TC-01, session requester, role requester, page p1): click link "New order" [requester/p1]: OK
- #20 2026-12-05T13:50:33.568Z **replay** action [OK] (TC-01, session requester, role requester, page p1): fill label "Item" [requester/p1]: OK
- #21 2026-12-05T13:50:33.582Z **replay** action [OK] (TC-01, session requester, role requester, page p1): fill label "Quantity" [requester/p1]: OK
- #22 2026-12-05T13:50:33.657Z **replay** action [OK] (TC-01, session requester, role requester, page p1): click button "Create order" [requester/p1]: OK
- #23 2026-12-05T13:50:33.676Z **replay** capture [OK] (TC-01, session requester, role requester, page p1): capture orderId from text of status: orderId=ORD-1005
- #24 2026-12-05T13:50:33.689Z **replay** assertion [OK] (TC-01, session requester, role requester, page p1): assert cell "Pending approval" in row with "ORD-1005" visible [requester/p1]: OK — expected: cell "Pending approval" in row with "ORD-1005" visible; observed: —
- #25 2026-12-05T13:50:33.698Z **replay** assertion [OK] (TC-01, session requester, role requester, page p1): assert button "Approve" in row with "ORD-1005" count 0 [requester/p1]: OK — expected: button "Approve" in row with "ORD-1005" count 0; observed: —
- #26 2026-12-05T13:50:33.704Z **replay** assertion [OK] (TC-01, session requester, role requester, page p1): assert button "Reject" in row with "ORD-1005" count 0 [requester/p1]: OK — expected: button "Reject" in row with "ORD-1005" count 0; observed: —
- #27 2026-12-05T13:50:33.725Z **replay** action [OK] (TC-01, session approver, role approver, page p1): navigate approver to http://127.0.0.1:47950/orders: OK
- #28 2026-12-05T13:50:33.742Z **replay** assertion [OK] (TC-01, session approver, role approver, page p1): assert text "Signed in as" text "Signed in as approver" [approver/p1]: OK — expected: text "Signed in as" text "Signed in as approver"; observed: —
- #29 2026-12-05T13:50:33.776Z **replay** action [OK] (TC-01, session approver, role approver, page p1): click button "Approve" in row with "ORD-1005" [approver/p1]: OK
- #30 2026-12-05T13:50:33.952Z **replay** assertion [OK] (TC-01, session approver, role approver, page p1): assert cell "Approved" in row with "ORD-1005" visible [approver/p1]: OK — expected: cell "Approved" in row with "ORD-1005" visible; observed: —
- #31 2026-12-05T13:50:33.976Z **replay** action [OK] (TC-01, session requester, role requester, page p1): navigate requester to http://127.0.0.1:47950/orders: OK
- #32 2026-12-05T13:50:33.998Z **replay** assertion [OK] (TC-01, session requester, role requester, page p1): assert cell "Approved" in row with "ORD-1005" visible [requester/p1]: OK — expected: cell "Approved" in row with "ORD-1005" visible; observed: —
- #33 2026-12-05T13:50:34.005Z **replay** case.result [PASS] (TC-01): case TC-01: PASS
- #34 2026-12-05T13:50:34.009Z **replay** run.finished [completed]: run completed: PASS 2, FAIL 0, BLOCKED 0, SKIPPED 0, NOT_RUN 0 — replay of scenario sc_06wvdnqo revision 2 finished

### Planned but not executed

Every planned case has recorded activity.

## Defects and blocked cases

No defects, failed assertions or blocked cases were recorded.

## Human interventions and retests

### Notes

No notes.

### Instructions

No instructions.

### Manual interventions

- #8 2026-12-05T13:50:32.451Z human [confirmed]: checkpoint s7: Checked the window: done.
- #12 2026-12-05T13:50:33.456Z human [confirmed]: checkpoint s8: Checked the window: done.

### Control transitions

No control transitions.

### Plan revisions

- #3 2026-12-05T13:50:31.426Z replay [approved]: plan from scenario sc_06wvdnqo revision 2 (2 cases) — [plan.r1.md](<plan.r1.md>)

### Uncertain operations and reconciliation

No uncertain operations.

### Retests

No retests.

## Cleanup and remaining work

No cleanup was recorded.

### Limitations

None recorded.
