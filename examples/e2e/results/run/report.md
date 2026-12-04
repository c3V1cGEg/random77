# Test report: Order management – create validation & cancel confirmation

Generated 2026-12-04T23:25:42.665Z from the recorded run events #1–#100; no test steps were re-executed.

| | |
|---|---|
| Suite | Demo Orders – order management (`s_khmg4fws`) |
| Run | `r_c31z4vnm` |
| Task | AC1: A new order needs an item and a whole-number quantity 1–99; anything else is rejected with an error message and no order is created. AC2: Cancelling an open order asks for confirmation; dismissing keeps it Open; confirming sets status Cancelled. Scope: happy path, quantity boundaries 0/1/99/100, both confirmation outcomes. Session: tester. |
| Environment | local – http://127.0.0.1:47950 |
| Skill version | not recorded |
| Mode | interactive |
| Plan | revision 1 (approved, approved revision 1) |
| Status | completed |
| Started / ended | 2026-12-04T23:22:26.770Z / 2026-12-04T23:25:41.380Z |
| Outcome | 6 PASS, 1 FAIL. Defect: quantity 100 accepted (ORD-1007 created) — upper bound of 1–99 not enforced. Qty 0 rejection, 1/99 acceptance, happy path and both cancel-confirmation outcomes work as specified. |
| Strategies | happy-path, boundary, negative, functional-ui |

## Summary

**6 passed, 1 failed, 0 blocked, 0 skipped, 0 not run** (7 cases, 3 defect(s) or failed assertion(s)).

Browser sessions:

- `tester`: profile `tester`, role Order clerk

## Cases

| Case ID | Title | Expected | Observed | Result | Evidence |
|---|---|---|---|---|---|
| TC-01 | Happy path: create QA-happy-path, qty 5 | f3e42 exactText "Open" | Happy path order ORD-1004 created as expected | PASS | [TC-01-final-tester-p1.png](<screenshots/TC-01-final-tester-p1.png>) |
| TC-02 | Boundary: quantity 0 rejected (QA-boundary-0) | text "QA-boundary-0" count 0 | Quantity 0 correctly rejected, no order created | PASS | [TC-02-error-tester-p1.png](<screenshots/TC-02-error-tester-p1.png>)<br>[TC-02-final-tester-p1.png](<screenshots/TC-02-final-tester-p1.png>) |
| TC-03 | Boundary: quantity 1 accepted (QA-boundary-1) | f8e49 exactText "Open" | Lower boundary 1 accepted (ORD-1005) | PASS | [TC-03-final-tester-p1.png](<screenshots/TC-03-final-tester-p1.png>) |
| TC-04 | Boundary: quantity 99 accepted (QA-boundary-99) | f10e56 exactText "Open" | Upper boundary 99 accepted (ORD-1006) | PASS | [TC-04-final-tester-p1.png](<screenshots/TC-04-final-tester-p1.png>) |
| TC-05 | Boundary: quantity 100 rejected (QA-boundary-100) | text "QA-boundary-100" count 0 | 1 | FAIL | [TC-05-fail-qty100-accepted-tester-p1.png](<screenshots/TC-05-fail-qty100-accepted-tester-p1.png>) |
| TC-06 | Cancel ORD-1002, dismiss confirmation → stays Open | f13e5 exactText "Open" | Dismissing the cancel confirmation keeps the order Open | PASS | [TC-06-final-tester-p1.png](<screenshots/TC-06-final-tester-p1.png>) |
| TC-07 | Cancel ORD-1004 (QA-happy-path), confirm → Cancelled | f13e5 exactText "Open" | Confirming cancellation sets status to Cancelled | PASS | [TC-07-final-tester-p1.png](<screenshots/TC-07-final-tester-p1.png>) |

## Actual execution timeline

- #1 2026-12-04T23:22:26.785Z **agent** run.started: run "Order management – create validation & cancel confirmation" started in suite "Demo Orders – order management"
- #2 2026-12-04T23:22:26.791Z **agent** plan.revised [awaiting_approval]: plan revision 1 (0 cases) — [plan.r1.md](<plan.r1.md>)
- #3 2026-12-04T23:22:26.793Z **agent** run.attached: agent attached to run
- #4 2026-12-04T23:22:30.832Z **human** plan.approved [approved]: plan revision 1 approved: Approved by the tester.
- #5 2026-12-04T23:22:40.172Z **agent** action [BLOCKED:NOT_ATTACHED] (session tester): open session tester (profile tester): BLOCKED
- #6 2026-12-04T23:22:48.776Z **server** run.interrupted [interrupted]: agent session disconnected; run is interrupted and resumable (browser sessions kept open)
- #7 2026-12-04T23:22:50.872Z **agent** run.resumed: interrupted run resumed by explicit attach; state must be re-observed before mutations
- #8 2026-12-04T23:22:50.873Z **agent** run.attached: agent attached to run
- #9 2026-12-04T23:22:55.380Z **agent** session.opened [OK] (session tester): open session tester (profile tester): OK
- #10 2026-12-04T23:23:03.032Z **agent** observation [BLOCKED:NOT_ATTACHED] (session tester, page p1): snapshot tester/p1: BLOCKED
- #11 2026-12-04T23:23:12.227Z **server** run.interrupted [interrupted]: agent session disconnected; run is interrupted and resumable (browser sessions kept open)
- #12 2026-12-04T23:23:12.284Z **agent** run.resumed: interrupted run resumed by explicit attach; state must be re-observed before mutations
- #13 2026-12-04T23:23:12.288Z **agent** run.attached: agent attached to run
- #14 2026-12-04T23:23:13.749Z **agent** observation [OK] (session tester, page p1): snapshot tester/p1: OK
- #15 2026-12-04T23:23:16.387Z **agent** reconciled [reconciled]: Re-observed after reattach: tester session on /orders, "Signed in as tester" shown. Baseline: 3 orders (ORD-1001 Open, ORD-1002 Open, ORD-1003 Shipped). No QA orders exist. No steps executed yet.
- #16 2026-12-04T23:23:18.980Z **agent** case.started (TC-01, session tester, role Order clerk): Create order with valid item and quantity 5
- #17 2026-12-04T23:23:19.609Z **agent** action [OK] (TC-01, session tester, page p1): click link "New order" [tester/p1]: OK
- #18 2026-12-04T23:23:21.259Z **agent** observation [OK] (TC-01, session tester, page p1): snapshot tester/p1: OK
- #19 2026-12-04T23:23:22.873Z **agent** action [OK] (TC-01, session tester, page p1): fill label "Item" [tester/p1]: OK
- #20 2026-12-04T23:23:23.625Z **agent** action [OK] (TC-01, session tester, page p1): fill label "Quantity" [tester/p1]: OK
- #21 2026-12-04T23:23:25.193Z **agent** action [OK] (TC-01, session tester, page p1): click button "Create order" [tester/p1]: OK
- #22 2026-12-04T23:23:26.539Z **human** control [PAUSE_REQUESTED]: pause → PAUSE_REQUESTED
- #23 2026-12-04T23:23:26.561Z **agent** observation [OK] (TC-01, session tester, page p1): snapshot tester/p1: OK
- #24 2026-12-04T23:23:28.841Z **agent** assertion [BLOCKED:PAUSED] (TC-01, session tester, page p1): assert row "ORD-1004" text "QA-happy-path 5 Open" [tester/p1]: BLOCKED
- #25 2026-12-04T23:23:37.051Z **human** note: Paused briefly to watch the order list; nothing changed in the application. (about #24)
- #26 2026-12-04T23:23:37.070Z **human** control [RUNNING]: resume → RUNNING
- #27 2026-12-04T23:23:42.353Z **agent** assertion [OK] (TC-01, session tester, page p1): assert row "ORD-1004" text "QA-happy-path" [tester/p1]: OK — expected: row "ORD-1004" text "QA-happy-path"; observed: —
- #28 2026-12-04T23:23:44.303Z **agent** assertion [OK] (TC-01, session tester, page p1): assert f3e41 exactText 5 [tester/p1]: OK — expected: f3e41 exactText 5; observed: —
- #29 2026-12-04T23:23:45.156Z **agent** assertion [OK] (TC-01, session tester, page p1): assert f3e42 exactText "Open" [tester/p1]: OK — expected: f3e42 exactText "Open"; observed: —
- #30 2026-12-04T23:23:46.743Z **agent** screenshot [OK] (TC-01, session tester, page p1): screenshot tester/p1: OK — [TC-01-final-tester-p1.png](<screenshots/TC-01-final-tester-p1.png>)
- #31 2026-12-04T23:23:50.232Z **agent** case.result [PASS] (TC-01): Happy path order ORD-1004 created as expected — expected: Order created; listed with item QA-happy-path, qty 5, status Open; observed: Status message "Order ORD-1004 created."; row ORD-1004: QA-happy-path, 5, Open, Cancel button present — [TC-01-final-tester-p1.png](<screenshots/TC-01-final-tester-p1.png>)
- #32 2026-12-04T23:23:51.778Z **agent** case.started (TC-02, session tester): Submit qty 0; expect error and no order. Baseline 4 orders.
- #33 2026-12-04T23:23:52.454Z **agent** action [OK] (TC-02, session tester, page p1): click link "New order" [tester/p1]: OK
- #34 2026-12-04T23:23:54.302Z **agent** action [OK] (TC-02, session tester, page p1): fill label "Item" [tester/p1]: OK
- #35 2026-12-04T23:23:55.048Z **agent** action [OK] (TC-02, session tester, page p1): fill label "Quantity" [tester/p1]: OK
- #36 2026-12-04T23:23:56.475Z **agent** action [OK] (TC-02, session tester, page p1): click button "Create order" [tester/p1]: OK
- #37 2026-12-04T23:23:58.350Z **agent** observation [OK] (TC-02, session tester, page p1): snapshot tester/p1: OK
- #38 2026-12-04T23:24:00.267Z **agent** assertion [OK] (TC-02, session tester, page p1): assert alert text "Quantity must be a whole number between 1 and 99" [tester/p1]: OK — expected: alert text "Quantity must be a whole number between 1 and 99"; observed: —
- #39 2026-12-04T23:24:01.826Z **agent** screenshot [OK] (TC-02, session tester, page p1): screenshot tester/p1: OK — [TC-02-error-tester-p1.png](<screenshots/TC-02-error-tester-p1.png>)
- #40 2026-12-04T23:24:03.533Z **agent** action [OK] (TC-02, session tester, page p1): click link "Back to orders" [tester/p1]: OK
- #41 2026-12-04T23:24:05.149Z **agent** observation [OK] (TC-02, session tester, page p1): snapshot tester/p1 scope table: OK
- #42 2026-12-04T23:24:06.976Z **agent** assertion [OK] (TC-02, session tester, page p1): assert text "QA-boundary-0" count 0 [tester/p1]: OK — expected: text "QA-boundary-0" count 0; observed: —
- #43 2026-12-04T23:24:08.306Z **agent** screenshot [OK] (TC-02, session tester, page p1): screenshot tester/p1: OK — [TC-02-final-tester-p1.png](<screenshots/TC-02-final-tester-p1.png>)
- #44 2026-12-04T23:24:11.502Z **agent** case.result [PASS] (TC-02): Quantity 0 correctly rejected, no order created — expected: Qty 0 rejected with error message; no QA-boundary-0 order; order count stays 4; observed: Alert "Quantity must be a whole number between 1 and 99."; form kept values; order list still 4 rows (ORD-1001..1004), no QA-boundary-0 — [TC-02-error-tester-p1.png](<screenshots/TC-02-error-tester-p1.png>), [TC-02-final-tester-p1.png](<screenshots/TC-02-final-tester-p1.png>)
- #45 2026-12-04T23:24:12.960Z **agent** case.started (TC-03, session tester): Submit qty 1; expect order created, Open, qty 1
- #46 2026-12-04T23:24:13.583Z **agent** action [OK] (TC-03, session tester, page p1): click link "New order" [tester/p1]: OK
- #47 2026-12-04T23:24:15.412Z **agent** action [OK] (TC-03, session tester, page p1): fill label "Item" [tester/p1]: OK
- #48 2026-12-04T23:24:16.155Z **agent** action [OK] (TC-03, session tester, page p1): fill label "Quantity" [tester/p1]: OK
- #49 2026-12-04T23:24:17.802Z **agent** action [OK] (TC-03, session tester, page p1): click button "Create order" [tester/p1]: OK
- #50 2026-12-04T23:24:19.273Z **agent** observation [OK] (TC-03, session tester, page p1): snapshot tester/p1: OK
- #51 2026-12-04T23:24:21.237Z **agent** assertion [OK] (TC-03, session tester, page p1): assert f8e48 exactText 1 [tester/p1]: OK — expected: f8e48 exactText 1; observed: —
- #52 2026-12-04T23:24:22.088Z **agent** assertion [OK] (TC-03, session tester, page p1): assert f8e49 exactText "Open" [tester/p1]: OK — expected: f8e49 exactText "Open"; observed: —
- #53 2026-12-04T23:24:23.505Z **agent** screenshot [OK] (TC-03, session tester, page p1): screenshot tester/p1: OK — [TC-03-final-tester-p1.png](<screenshots/TC-03-final-tester-p1.png>)
- #54 2026-12-04T23:24:26.455Z **agent** case.result [PASS] (TC-03): Lower boundary 1 accepted (ORD-1005) — expected: Qty 1 accepted; listed with qty 1, status Open; observed: "Order ORD-1005 created."; row ORD-1005: QA-boundary-1, 1, Open — [TC-03-final-tester-p1.png](<screenshots/TC-03-final-tester-p1.png>)
- #55 2026-12-04T23:24:27.811Z **agent** case.started (TC-04, session tester): Submit qty 99; expect order created, Open, qty 99
- #56 2026-12-04T23:24:28.483Z **agent** action [OK] (TC-04, session tester, page p1): click link "New order" [tester/p1]: OK
- #57 2026-12-04T23:24:30.218Z **agent** action [OK] (TC-04, session tester, page p1): fill label "Item" [tester/p1]: OK
- #58 2026-12-04T23:24:30.956Z **agent** action [OK] (TC-04, session tester, page p1): fill label "Quantity" [tester/p1]: OK
- #59 2026-12-04T23:24:32.721Z **agent** action [OK] (TC-04, session tester, page p1): click button "Create order" [tester/p1]: OK
- #60 2026-12-04T23:24:34.106Z **agent** observation [OK] (TC-04, session tester, page p1): snapshot tester/p1: OK
- #61 2026-12-04T23:24:36.069Z **agent** assertion [OK] (TC-04, session tester, page p1): assert f10e55 exactText 99 [tester/p1]: OK — expected: f10e55 exactText 99; observed: —
- #62 2026-12-04T23:24:36.922Z **agent** assertion [OK] (TC-04, session tester, page p1): assert f10e56 exactText "Open" [tester/p1]: OK — expected: f10e56 exactText "Open"; observed: —
- #63 2026-12-04T23:24:38.490Z **agent** screenshot [OK] (TC-04, session tester, page p1): screenshot tester/p1: OK — [TC-04-final-tester-p1.png](<screenshots/TC-04-final-tester-p1.png>)
- #64 2026-12-04T23:24:41.332Z **agent** case.result [PASS] (TC-04): Upper boundary 99 accepted (ORD-1006) — expected: Qty 99 accepted; listed with qty 99, status Open; observed: "Order ORD-1006 created."; row ORD-1006: QA-boundary-99, 99, Open — [TC-04-final-tester-p1.png](<screenshots/TC-04-final-tester-p1.png>)
- #65 2026-12-04T23:24:42.734Z **agent** case.started (TC-05, session tester): Submit qty 100; expect error, no order. Baseline 6 orders.
- #66 2026-12-04T23:24:43.415Z **agent** action [OK] (TC-05, session tester, page p1): click link "New order" [tester/p1]: OK
- #67 2026-12-04T23:24:45.390Z **agent** action [OK] (TC-05, session tester, page p1): fill label "Item" [tester/p1]: OK
- #68 2026-12-04T23:24:46.131Z **agent** action [OK] (TC-05, session tester, page p1): fill label "Quantity" [tester/p1]: OK
- #69 2026-12-04T23:24:47.869Z **agent** action [OK] (TC-05, session tester, page p1): click button "Create order" [tester/p1]: OK
- #70 2026-12-04T23:24:49.632Z **agent** observation [OK] (TC-05, session tester, page p1): snapshot tester/p1: OK
- #71 2026-12-04T23:24:53.016Z **agent** assertion [FAILED] (TC-05, session tester, page p1): assert text "QA-boundary-100" count 0 [tester/p1]: FAILED (actual 1) — expected: text "QA-boundary-100" count 0; observed: 1
- #72 2026-12-04T23:24:54.039Z **agent** assertion [FAILED] (TC-05, session tester, page p1): assert alert visible [tester/p1]: FAILED (actual element not found) — expected: alert visible; observed: element not found
- #73 2026-12-04T23:24:55.854Z **agent** screenshot [OK] (TC-05, session tester, page p1): screenshot tester/p1: OK — [TC-05-fail-qty100-accepted-tester-p1.png](<screenshots/TC-05-fail-qty100-accepted-tester-p1.png>)
- #74 2026-12-04T23:24:59.676Z **agent** defect [DEFECT] (TC-05): Upper quantity bound not enforced: 100 accepted and persisted as ORD-1007 — expected: Quantity 100 rejected with error "Quantity must be a whole number between 1 and 99."; no order created (AC1, business rule 1–99); observed: No error shown; status "Order ORD-1007 created."; row ORD-1007 QA-boundary-100, qty 100, Open. Order count 6 → 7. (Qty 0 is correctly rejected, so the upper-bound check is off by one.) — [TC-05-fail-qty100-accepted-tester-p1.png](<screenshots/TC-05-fail-qty100-accepted-tester-p1.png>)
- #75 2026-12-04T23:25:01.735Z **agent** case.result [FAIL] (TC-05): FAIL: quantity 100 accepted (defect) — expected: Qty 100 rejected with error message; no QA-boundary-100 order; count stays 6; observed: Accepted without error; ORD-1007 (QA-boundary-100, 100, Open) created; count 7 — [TC-05-fail-qty100-accepted-tester-p1.png](<screenshots/TC-05-fail-qty100-accepted-tester-p1.png>)
- #76 2026-12-04T23:25:05.511Z **agent** case.started (TC-06, session tester): Precondition verified: ORD-1002 Open. Click Cancel ORD-1002, expect confirmation, dismiss it.
- #77 2026-12-04T23:25:06.236Z **server** dialog.opened (session tester, page p1): confirm dialog d_t5r3gunz opened during browser_click: Cancel order ORD-1002? This cannot be undone.
- #78 2026-12-04T23:25:06.239Z **agent** action [DIALOG_PENDING] (TC-06, session tester, page p1): click button "Cancel ORD-1002" [tester/p1]: DIALOG_PENDING
- #79 2026-12-04T23:25:08.107Z **agent** assertion [OK] (TC-06, session tester): assert dialog confirm "Cancel order ORD-1002?": OK — expected: confirm "Cancel order ORD-1002?"; observed: —
- #80 2026-12-04T23:25:09.398Z **agent** action [OK] (TC-06, session tester, page p1): click button "Cancel ORD-1002" [tester/p1]: OK
- #81 2026-12-04T23:25:09.408Z **agent** dialog.resolved [OK] (TC-06, session tester, page p1): dismiss dialog d_t5r3gunz (confirm: Cancel order ORD-1002? This cannot be undone.): OK
- #82 2026-12-04T23:25:11.024Z **agent** observation [OK] (TC-06, session tester, page p1): snapshot tester/p1 scope row "ORD-1002": OK
- #83 2026-12-04T23:25:13.323Z **agent** action [OK] (TC-06, session tester, page p1): navigate tester to http://127.0.0.1:47950/orders: OK
- #84 2026-12-04T23:25:14.992Z **agent** observation [OK] (TC-06, session tester, page p1): snapshot tester/p1 scope row "ORD-1002": OK
- #85 2026-12-04T23:25:16.664Z **agent** assertion [OK] (TC-06, session tester, page p1): assert f13e5 exactText "Open" [tester/p1]: OK — expected: f13e5 exactText "Open"; observed: —
- #86 2026-12-04T23:25:18.021Z **agent** screenshot [OK] (TC-06, session tester, page p1): screenshot tester/p1: OK — [TC-06-final-tester-p1.png](<screenshots/TC-06-final-tester-p1.png>)
- #87 2026-12-04T23:25:21.127Z **agent** case.result [PASS] (TC-06): Dismissing the cancel confirmation keeps the order Open — expected: Confirmation shown; after dismiss ORD-1002 remains Open; observed: Native confirm "Cancel order ORD-1002? This cannot be undone." shown; dismissed; ORD-1002 status Open immediately and after reload — [TC-06-final-tester-p1.png](<screenshots/TC-06-final-tester-p1.png>)
- #88 2026-12-04T23:25:22.518Z **agent** case.started (TC-07, session tester): Precondition: ORD-1004 created in TC-01 by this run, Open. Click Cancel ORD-1004, accept confirmation.
- #89 2026-12-04T23:25:24.266Z **server** dialog.opened (session tester, page p1): confirm dialog d_w6rzrisl opened during browser_click: Cancel order ORD-1004? This cannot be undone.
- #90 2026-12-04T23:25:24.277Z **agent** action [DIALOG_PENDING] (TC-07, session tester, page p1): click button "Cancel ORD-1004" [tester/p1]: DIALOG_PENDING
- #91 2026-12-04T23:25:26.277Z **agent** assertion [OK] (TC-07, session tester): assert dialog confirm "Cancel order ORD-1004?": OK — expected: confirm "Cancel order ORD-1004?"; observed: —
- #92 2026-12-04T23:25:28.170Z **agent** action [OK] (TC-07, session tester, page p1): click button "Cancel ORD-1004" [tester/p1]: OK
- #93 2026-12-04T23:25:28.181Z **agent** dialog.resolved [OK] (TC-07, session tester, page p1): accept dialog d_w6rzrisl (confirm: Cancel order ORD-1004? This cannot be undone.): OK
- #94 2026-12-04T23:25:29.473Z **agent** observation [OK] (TC-07, session tester, page p1): snapshot tester/p1: OK
- #95 2026-12-04T23:25:31.385Z **agent** assertion [OK] (TC-07, session tester, page p1): assert f13e41 exactText "Cancelled" [tester/p1]: OK — expected: f13e41 exactText "Cancelled"; observed: —
- #96 2026-12-04T23:25:32.281Z **agent** assertion [OK] (TC-07, session tester, page p1): assert f13e5 exactText "Open" [tester/p1]: OK — expected: f13e5 exactText "Open"; observed: —
- #97 2026-12-04T23:25:34.054Z **agent** screenshot [OK] (TC-07, session tester, page p1): screenshot tester/p1: OK — [TC-07-final-tester-p1.png](<screenshots/TC-07-final-tester-p1.png>)
- #98 2026-12-04T23:25:37.520Z **agent** case.result [PASS] (TC-07): Confirming cancellation sets status to Cancelled — expected: Confirmation shown; after accept ORD-1004 status Cancelled; other orders unchanged; observed: Native confirm "Cancel order ORD-1004? This cannot be undone." shown; accepted; ORD-1004 status Cancelled, Cancel button removed; ORD-1001/1002 Open, ORD-1003 Shipped, ORD-1005/1006/1007 Open (unchanged) — [TC-07-final-tester-p1.png](<screenshots/TC-07-final-tester-p1.png>)
- #99 2026-12-04T23:25:39.367Z **agent** cleanup [skipped]: App has no delete. Remaining test data created by this run: ORD-1004 QA-happy-path (Cancelled), ORD-1005 QA-boundary-1 (Open), ORD-1006 QA-boundary-99 (Open), ORD-1007 QA-boundary-100 (Open, created due to TC-05 defect; left Open as evidence, not cancelled outside plan). ORD-1002 unchanged (Open). ORD-1001/1003 untouched.
- #100 2026-12-04T23:25:41.383Z **agent** run.finished [completed]: run completed: PASS 6, FAIL 1, BLOCKED 0, SKIPPED 0, NOT_RUN 0 — 6 PASS, 1 FAIL. Defect: quantity 100 accepted (ORD-1007 created) — upper bound of 1–99 not enforced. Qty 0 rejection, 1/99 acceptance, happy path and both cancel-confirmation outcomes work as specified.

### Planned but not executed

Every planned case has recorded activity.

## Defects and blocked cases

### #71 TC-05: assert text "QA-boundary-100" count 0 [tester/p1]: FAILED (actual 1)

Source: failed assertion; session tester.

Steps to reproduce (as executed):

1. click link "New order" [tester/p1]: OK (#66)
2. fill label "Item" [tester/p1]: OK (#67)
3. fill label "Quantity" [tester/p1]: OK (#68)
4. click button "Create order" [tester/p1]: OK (#69)

- Expected: text "QA-boundary-100" count 0
- Observed: 1

### #72 TC-05: assert alert visible [tester/p1]: FAILED (actual element not found)

Source: failed assertion; session tester.

Steps to reproduce (as executed):

1. click link "New order" [tester/p1]: OK (#66)
2. fill label "Item" [tester/p1]: OK (#67)
3. fill label "Quantity" [tester/p1]: OK (#68)
4. click button "Create order" [tester/p1]: OK (#69)

- Expected: alert visible
- Observed: element not found

### #74 TC-05: Upper quantity bound not enforced: 100 accepted and persisted as ORD-1007

Source: defect reported by the agent.

Steps to reproduce (as executed):

1. click link "New order" [tester/p1]: OK (#66)
2. fill label "Item" [tester/p1]: OK (#67)
3. fill label "Quantity" [tester/p1]: OK (#68)
4. click button "Create order" [tester/p1]: OK (#69)

- Expected: Quantity 100 rejected with error "Quantity must be a whole number between 1 and 99."; no order created (AC1, business rule 1–99)
- Observed: No error shown; status "Order ORD-1007 created."; row ORD-1007 QA-boundary-100, qty 100, Open. Order count 6 → 7. (Qty 0 is correctly rejected, so the upper-bound check is off by one.)
- Evidence: [TC-05-fail-qty100-accepted-tester-p1.png](<screenshots/TC-05-fail-qty100-accepted-tester-p1.png>)

## Human interventions and retests

### Notes

- #25 2026-12-04T23:23:37.051Z human: Paused briefly to watch the order list; nothing changed in the application. (about #24)

### Instructions

No instructions.

### Manual interventions

No manual interventions.

### Control transitions

- #22 2026-12-04T23:23:26.539Z human [PAUSE_REQUESTED]: pause → PAUSE_REQUESTED
- #26 2026-12-04T23:23:37.070Z human [RUNNING]: resume → RUNNING

### Plan revisions

- #2 2026-12-04T23:22:26.791Z agent [awaiting_approval]: plan revision 1 (0 cases) — [plan.r1.md](<plan.r1.md>)
- #4 2026-12-04T23:22:30.832Z human [approved]: plan revision 1 approved: Approved by the tester.

### Uncertain operations and reconciliation

- #15 2026-12-04T23:23:16.387Z agent [reconciled]: Re-observed after reattach: tester session on /orders, "Signed in as tester" shown. Baseline: 3 orders (ORD-1001 Open, ORD-1002 Open, ORD-1003 Shipped). No QA orders exist. No steps executed yet.

### Retests

No retests.

## Cleanup and remaining work

- #99 cleanup [skipped]: App has no delete. Remaining test data created by this run: ORD-1004 QA-happy-path (Cancelled), ORD-1005 QA-boundary-1 (Open), ORD-1006 QA-boundary-99 (Open), ORD-1007 QA-boundary-100 (Open, created due to TC-05 defect; left Open as evidence, not cancelled outside plan). ORD-1002 unchanged (Open). ORD-1001/1003 untouched.

### Limitations

None recorded.
