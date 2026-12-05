Test the order approval workflow in Demo Orders (local environment) with the browser-testing skill, using two users at the same time: the `requester` session and the `approver` session.

Acceptance criteria:
1. An order created by the requester has the status "Pending approval". The requester has no Approve or Reject buttons.
2. The approver sees Approve and Reject buttons for pending orders. Approving sets the status to "Approved", and the requester then sees "Approved".
3. Rejecting asks for a reason. Cancelling that prompt changes nothing. A reason is required: an empty reason must not reject the order. With a reason, the status becomes "Rejected" and the requester sees the reason.

Cover requester → approver → requester for an approval and for a rejection, plus the empty-reason case. I will sign in both windows myself when you ask. Show me the plan for approval first. Finish with the report.
