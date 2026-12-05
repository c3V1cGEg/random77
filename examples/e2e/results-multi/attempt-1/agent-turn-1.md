# Agent turn 1

Prompt: Test the order approval workflow in Demo Orders (local environment) with the browser-testing skill, using two users at the same time: the `requester` session and the `approver` session.

Acceptance criteria:
1. An order created by the requester has the status "Pending approval". The requester has no Approve or Reject buttons.
2. The approver sees Approve and Reject buttons for pending orders. Approving sets the status to "Approved", and the requester then sees "Approved".
3. Rejecting asks for a reason. Cancelling that prompt changes nothing. A reason is required: an empty reason must not reject the order. With a reason, the status becomes "Rejected" and the requester sees the reason.

Cover requester → approver → requester for an approval and for a rejection, plus the empty-reason case. I will sign in both windows myself when you ask. Show me the plan for approval first. Finish with the report.

Duration: 42 s, agent steps: 8, cost (USD): 0.34065020000000007

## Final message

I've published the test plan for approval. Nothing has been done in the browsers yet.

**Plan, revision 2 (awaiting approval):** http://127.0.0.1:47901/runs/r_4x2n3l2a

- **Sessions:** `requester` uses the requester profile and `approver` uses the approver profile. Both stay open for the whole run, and I'll check who is signed in before changing anything in either window.
- **Methods:** a normal walk-through plus the hand-off between the two users, a check that only the approver has the approval buttons, and the cancel and empty-reason cases.

| Case | What happens | What should be seen |
|---|---|---|
| TC-01 | Requester creates `QA-approve` | Status is "Pending approval" and the requester has no Approve or Reject buttons |
| TC-02 | Approver approves `QA-approve`, then the requester reloads | The approver sees both buttons; status becomes "Approved" in both windows |
| TC-03 | Requester creates `QA-reject`; approver clicks Reject and cancels the reason prompt | Status stays "Pending approval" in both windows |
| TC-04 | Requester creates `QA-empty-reason`; approver rejects with an empty reason | The order is not rejected and stays "Pending approval" |
| TC-05 | Approver rejects `QA-reject` with a reason, then the requester reloads | Status is "Rejected" and the requester sees the reason |

- **Separate order for the empty-reason case:** TC-04 gets its own order so that, if an empty reason does reject an order, the reject-with-reason case can still run.
- **Not covered:** a reason that is only spaces, length limits on the reason, the requester cancelling their own order, and both users acting at the same moment.
- **Test data left behind:** the app has no delete, so the three `QA-*` orders will stay and I'll list them in the cleanup notes. ORD-1001 to ORD-1003 won't be touched, and neither window will be signed out.
- **Screenshots:** the final state of each case and every failed check.

**Next steps:**
1. Approve the plan in the run page, or tell me what to change.
2. I'll then open both Chrome windows and ask you to sign in to each one.
