# Test report: TC-01 order approval handoff

Generated 2026-12-05T13:50:24.209Z from the recorded run events #1–#55; no test steps were re-executed.

| | |
|---|---|
| Suite | Demo Orders – approval workflow (`s_u8hlxibu`) |
| Run | `r_1gi6neo8` |
| Task | TC-01: Requester creates an order (qty 2) → Pending approval, no Approve/Reject for requester; approver finds it by captured ID and approves → Approved; requester sees Approved. |
| Environment | local http://127.0.0.1:47950 |
| Skill version | not recorded |
| Mode | interactive |
| Plan | revision 1 (approved, approved revision 1) |
| Status | completed |
| Started / ended | 2026-12-05T13:47:49.277Z / 2026-12-05T13:50:23.103Z |
| Outcome | TC-01 is recorded as FAIL because of 2 failed identity checks caused by a wrong agent locator. All business checks for ORD-1004 passed (Pending approval, no buttons for the requester, Approved by the approver, Approved for the requester), and no app defect was found. A clean retest is recommended before this run is turned into a replay scenario. Remaining test data: ORD-1004. |
| Strategies | happy-path, multi-user |

## Summary

**0 passed, 1 failed, 0 blocked, 0 skipped, 0 not run** (1 cases, 2 defect(s) or failed assertion(s)).

Browser sessions:

- `requester`: profile `requester`, role Requester
- `approver`: profile `approver`, role Approver

## Cases

| Case ID | Title | Expected | Observed | Result | Evidence |
|---|---|---|---|---|---|
| TC-01 | Requester's order is approved by the approver | paragraph in paragraph with "Signed in as" text "Signed in as requester" | element not found | FAIL<br>_requester (Requester), approver (Approver)_ | [TC-01-step1-requester-pending-requester-p1.png](<screenshots/TC-01-step1-requester-pending-requester-p1.png>)<br>[TC-01-step2-approver-approved-approver-p1.png](<screenshots/TC-01-step2-approver-approved-approver-p1.png>)<br>[TC-01-step3-requester-approved-requester-p1.png](<screenshots/TC-01-step3-requester-approved-requester-p1.png>) |

## Actual execution timeline

- #1 2026-12-05T13:47:49.293Z **agent** run.started: run "TC-01 order approval handoff" started in suite "Demo Orders – approval workflow"
- #2 2026-12-05T13:47:49.299Z **agent** plan.revised [awaiting_approval]: plan revision 1 (0 cases) — [plan.r1.md](<plan.r1.md>)
- #3 2026-12-05T13:47:49.301Z **agent** run.attached: agent attached to run
- #4 2026-12-05T13:47:53.264Z **human** plan.approved [approved]: plan revision 1 approved: Approved by the tester.
- #5 2026-12-05T13:47:56.315Z **agent** session.opened [OK] (session requester, role Requester): open session requester (profile requester): OK
- #6 2026-12-05T13:47:57.043Z **agent** session.opened [OK] (session approver, role Approver): open session approver (profile approver): OK
- #7 2026-12-05T13:47:59.223Z **agent** checkpoint (session requester, role Requester): Human signs in as requester in the requester window — expected: Page shows "Signed in as requester"; observed: —
- #8 2026-12-05T13:48:00.366Z **agent** checkpoint (session approver, role Approver): Human signs in as approver in the approver window — expected: Page shows "Signed in as approver"; observed: —
- #9 2026-12-05T13:48:10.481Z **agent** assertion [BLOCKED:NOT_ATTACHED] (session requester, role Requester, page p1): assert text "Signed in as" text "Signed in as requester" [requester/p1]: BLOCKED
- #10 2026-12-05T13:48:11.545Z **agent** assertion [BLOCKED:NOT_ATTACHED] (session approver, role Approver, page p1): assert text "Signed in as" text "Signed in as approver" [approver/p1]: BLOCKED
- #11 2026-12-05T13:48:16.873Z **server** run.interrupted [interrupted]: agent session disconnected; run is interrupted and resumable (browser sessions kept open)
- #12 2026-12-05T13:48:18.189Z **agent** run.resumed: interrupted run resumed by explicit attach; state must be re-observed before mutations
- #13 2026-12-05T13:48:18.190Z **agent** run.attached: agent attached to run
- #14 2026-12-05T13:48:19.779Z **agent** observation [OK] (session requester, role Requester, page p1): snapshot requester/p1: OK
- #15 2026-12-05T13:48:20.335Z **agent** observation [OK] (session approver, role Approver, page p1): snapshot approver/p1: OK
- #16 2026-12-05T13:48:23.370Z **agent** reconciled [reconciled]: Reattached after the MCP connection was lost (the earlier identity asserts were BLOCKED:NOT_ATTACHED, so nothing ran). Snapshots show both sessions on /orders: requester is "Signed in as requester" and approver is "Signed in as approver". Only seed orders ORD-1001..1003 are listed; nothing was created yet.
- #17 2026-12-05T13:48:24.126Z **agent** case.started (TC-01): case TC-01 started: Requester's order is approved by the approver
- #18 2026-12-05T13:48:36.109Z **agent** assertion [FAILED] (TC-01, session requester, role Requester, page p1): assert paragraph in paragraph with "Signed in as" text "Signed in as requester" [requester/p1]: FAILED (actual element not found) — expected: paragraph in paragraph with "Signed in as" text "Signed in as requester"; observed: element not found
- #19 2026-12-05T13:48:46.139Z **agent** assertion [FAILED] (TC-01, session approver, role Approver, page p1): assert paragraph in paragraph with "Signed in as" text "Signed in as approver" [approver/p1]: FAILED (actual element not found) — expected: paragraph in paragraph with "Signed in as" text "Signed in as approver"; observed: element not found
- #20 2026-12-05T13:48:53.837Z **agent** observation (TC-01): Identity asserts op_5tk1qisv and op_o6a71etl FAILED with "element not found" because the agent's locator was wrong: it looked for a paragraph inside a paragraph, and no such element exists. This is a test-tooling error, not an application result. The snapshots op_jcfqwzi7 and op_oozgqdj6 show "Signed in as requester" and "Signed in as approver". Re-checking with the correct locator {text:"Signed in as"}. — expected: Signed in as requester / Signed in as approver; observed: Element not found because of a wrong locator; the snapshots show the expected identities
- #21 2026-12-05T13:48:54.884Z **agent** assertion [OK] (TC-01, session requester, role Requester, page p1): assert text "Signed in as" text "Signed in as requester" [requester/p1]: OK — expected: text "Signed in as" text "Signed in as requester"; observed: —
- #22 2026-12-05T13:48:55.829Z **agent** assertion [OK] (TC-01, session approver, role Approver, page p1): assert text "Signed in as" text "Signed in as approver" [approver/p1]: OK — expected: text "Signed in as" text "Signed in as approver"; observed: —
- #23 2026-12-05T13:48:57.575Z **agent** action [OK] (TC-01, session requester, role Requester, page p1): click link "New order" [requester/p1]: OK
- #24 2026-12-05T13:48:59.029Z **agent** observation [OK] (TC-01, session requester, role Requester, page p1): snapshot requester/p1: OK
- #25 2026-12-05T13:49:01.042Z **agent** action [OK] (TC-01, session requester, role Requester, page p1): fill label "Item" [requester/p1]: OK
- #26 2026-12-05T13:49:02.490Z **agent** action [OK] (TC-01, session requester, role Requester, page p1): fill label "Quantity" [requester/p1]: OK
- #27 2026-12-05T13:49:03.964Z **agent** action [OK] (TC-01, session requester, role Requester, page p1): click button "Create order" [requester/p1]: OK
- #28 2026-12-05T13:49:05.274Z **agent** observation [OK] (TC-01, session requester, role Requester, page p1): snapshot requester/p1: OK
- #29 2026-12-05T13:49:07.524Z **agent** capture [OK] (TC-01, session requester, role Requester, page p1): capture orderId from text of status: orderId=ORD-1004
- #30 2026-12-05T13:49:09.597Z **agent** assertion [OK] (TC-01, session requester, role Requester, page p1): assert row "ORD-1004" text "Pending approval" [requester/p1]: OK — expected: row "ORD-1004" text "Pending approval"; observed: —
- #31 2026-12-05T13:49:10.788Z **agent** assertion [OK] (TC-01, session requester, role Requester, page p1): assert button "Approve" in row with "ORD-1004" count 0 [requester/p1]: OK — expected: button "Approve" in row with "ORD-1004" count 0; observed: —
- #32 2026-12-05T13:49:11.953Z **agent** assertion [OK] (TC-01, session requester, role Requester, page p1): assert button "Reject" in row with "ORD-1004" count 0 [requester/p1]: OK — expected: button "Reject" in row with "ORD-1004" count 0; observed: —
- #33 2026-12-05T13:49:13.618Z **agent** screenshot [OK] (TC-01, session requester, role Requester, page p1): screenshot requester/p1: OK — [TC-01-step1-requester-pending-requester-p1.png](<screenshots/TC-01-step1-requester-pending-requester-p1.png>)
- #34 2026-12-05T13:49:15.530Z **agent** action (TC-01, session requester, role Requester): Step 1: the requester created order ORD-1004 (item QA-TC01-20261205-1348a, quantity 2), captured as orderId. — expected: Status "Pending approval"; no Approve or Reject button in the row; observed: Status "Pending approval"; Approve count 0, Reject count 0
- #35 2026-12-05T13:49:17.605Z **agent** action [OK] (TC-01, session approver, role Approver, page p1): navigate approver to http://127.0.0.1:47950/orders: OK
- #36 2026-12-05T13:49:19.368Z **agent** observation [OK] (TC-01, session approver, role Approver, page p1): snapshot approver/p1 scope row "ORD-1004": OK
- #37 2026-12-05T13:49:22.133Z **agent** assertion [OK] (TC-01, session approver, role Approver, page p1): assert text "Signed in as" text "Signed in as approver" [approver/p1]: OK — expected: text "Signed in as" text "Signed in as approver"; observed: —
- #38 2026-12-05T13:49:23.803Z **agent** action [OK] (TC-01, session approver, role Approver, page p1): click button "Approve" in row with "ORD-1004" [approver/p1]: OK
- #39 2026-12-05T13:49:25.772Z **agent** assertion [OK] (TC-01, session approver, role Approver, page p1): assert row "ORD-1004" text "Approved" [approver/p1]: OK — expected: row "ORD-1004" text "Approved"; observed: —
- #40 2026-12-05T13:49:27.495Z **agent** observation [OK] (TC-01, session approver, role Approver, page p1): snapshot approver/p1 scope row "ORD-1004": OK
- #41 2026-12-05T13:49:29.563Z **agent** screenshot [OK] (TC-01, session approver, role Approver, page p1): screenshot approver/p1: OK — [TC-01-step2-approver-approved-approver-p1.png](<screenshots/TC-01-step2-approver-approved-approver-p1.png>)
- #42 2026-12-05T13:49:31.556Z **agent** action (TC-01, session approver, role Approver): Step 2: the approver found ORD-1004 by orderId (row showed "Pending approval" with "Approve ORD-1004" and "Reject ORD-1004" buttons) and clicked Approve. — expected: Status "Approved"; observed: Status "Approved"; the row's action buttons are gone
- #43 2026-12-05T13:49:32.173Z **agent** action [OK] (TC-01, session requester, role Requester, page p1): navigate requester to http://127.0.0.1:47950/orders: OK
- #44 2026-12-05T13:49:33.947Z **agent** assertion [OK] (TC-01, session requester, role Requester, page p1): assert row "ORD-1004" text "Approved" [requester/p1]: OK — expected: row "ORD-1004" text "Approved"; observed: —
- #45 2026-12-05T13:49:35.443Z **agent** screenshot [OK] (TC-01, session requester, role Requester, page p1): screenshot requester/p1: OK — [TC-01-step3-requester-approved-requester-p1.png](<screenshots/TC-01-step3-requester-approved-requester-p1.png>)
- #46 2026-12-05T13:49:36.945Z **agent** action (TC-01, session requester, role Requester): Step 3: the requester reloaded /orders and found ORD-1004 by orderId. — expected: Status "Approved"; observed: Status "Approved"
- #47 2026-12-05T13:50:07.119Z **server** run.interrupted [interrupted]: agent session disconnected; run is interrupted and resumable (browser sessions kept open)
- #48 2026-12-05T13:50:10.175Z **agent** run.resumed: interrupted run resumed by explicit attach; state must be re-observed before mutations
- #49 2026-12-05T13:50:10.176Z **agent** run.attached: agent attached to run
- #50 2026-12-05T13:50:12.908Z **agent** observation [OK] (TC-01, session requester, role Requester, page p1): snapshot requester/p1 scope row "ORD-1004": OK
- #51 2026-12-05T13:50:13.730Z **agent** observation [OK] (TC-01, session approver, role Approver, page p1): snapshot approver/p1 scope row "ORD-1004": OK
- #52 2026-12-05T13:50:16.499Z **agent** reconciled [reconciled]: Reattached after a second disconnect of the agent's own session (seq 47–49; no other agent attached). Both sessions still show ORD-1004 as "Approved". No mutations happened while detached; the blocked case_result and cleanup events were not recorded and are being submitted again now.
- #53 2026-12-05T13:50:19.717Z **agent** case.result [FAIL] (TC-01): Recorded as FAIL because of 2 failed assertions (#18, #19): the agent's identity checks used a wrong locator (a paragraph inside a paragraph) and got "element not found". This was a test-tooling error, not an app defect; the re-checks passed. All business checks passed for ORD-1004: "Pending approval" with no Approve or Reject button for the requester, "Approved" for the approver, then "Approved" for the requester. A clean retest (new case, retestOf TC-01) is recommended. — expected: All TC-01 checks pass; observed: All business checks passed; 2 identity checks failed because of a wrong agent locator — [TC-01-step1-requester-pending-requester-p1.png](<screenshots/TC-01-step1-requester-pending-requester-p1.png>), [TC-01-step2-approver-approved-approver-p1.png](<screenshots/TC-01-step2-approver-approved-approver-p1.png>), [TC-01-step3-requester-approved-requester-p1.png](<screenshots/TC-01-step3-requester-approved-requester-p1.png>)
- #54 2026-12-05T13:50:20.905Z **agent** cleanup [skipped]: The app has no delete. Remaining test data: ORD-1004 (QA-TC01-20261205-1348a, qty 2, Approved). Seed orders ORD-1001..1003 were not touched. Both sessions are left open and signed in.
- #55 2026-12-05T13:50:23.105Z **agent** run.finished [completed]: run completed: PASS 0, FAIL 1, BLOCKED 0, SKIPPED 0, NOT_RUN 0 — TC-01 is recorded as FAIL because of 2 failed identity checks caused by a wrong agent locator. All business checks for ORD-1004 passed (Pending approval, no buttons for the requester, Approved by the approver, Approved for the requester), and no app defect was found. A clean retest is recommended before this run is turned into a replay scenario. Remaining test data: ORD-1004.

### Planned but not executed

Every planned case has recorded activity.

## Defects and blocked cases

### #18 TC-01: assert paragraph in paragraph with "Signed in as" text "Signed in as requester" [requester/p1]: FAILED (actual element not found)

Source: failed assertion; session requester, role Requester.

- Expected: paragraph in paragraph with "Signed in as" text "Signed in as requester"
- Observed: element not found

### #19 TC-01: assert paragraph in paragraph with "Signed in as" text "Signed in as approver" [approver/p1]: FAILED (actual element not found)

Source: failed assertion; session approver, role Approver.

- Expected: paragraph in paragraph with "Signed in as" text "Signed in as approver"
- Observed: element not found

## Human interventions and retests

### Notes

No notes.

### Instructions

No instructions.

### Manual interventions

No manual interventions.

### Control transitions

No control transitions.

### Plan revisions

- #2 2026-12-05T13:47:49.299Z agent [awaiting_approval]: plan revision 1 (0 cases) — [plan.r1.md](<plan.r1.md>)
- #4 2026-12-05T13:47:53.264Z human [approved]: plan revision 1 approved: Approved by the tester.

### Uncertain operations and reconciliation

- #16 2026-12-05T13:48:23.370Z agent [reconciled]: Reattached after the MCP connection was lost (the earlier identity asserts were BLOCKED:NOT_ATTACHED, so nothing ran). Snapshots show both sessions on /orders: requester is "Signed in as requester" and approver is "Signed in as approver". Only seed orders ORD-1001..1003 are listed; nothing was created yet.
- #52 2026-12-05T13:50:16.499Z agent [reconciled]: Reattached after a second disconnect of the agent's own session (seq 47–49; no other agent attached). Both sessions still show ORD-1004 as "Approved". No mutations happened while detached; the blocked case_result and cleanup events were not recorded and are being submitted again now.

### Retests

No retests.

## Cleanup and remaining work

- #54 cleanup [skipped]: The app has no delete. Remaining test data: ORD-1004 (QA-TC01-20261205-1348a, qty 2, Approved). Seed orders ORD-1001..1003 were not touched. Both sessions are left open and signed in.

### Limitations

None recorded.
