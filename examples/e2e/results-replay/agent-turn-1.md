# Agent turn 1

Prompt: Test the order approval workflow in Demo Orders (local environment) with the browser-testing skill, using the `requester` and `approver` sessions. The run will be recorded as a replay scenario afterwards.

One case, TC-01 "Requester's order is approved by the approver":
1. The requester creates an order (quantity 2). Its status is "Pending approval", and the requester has no Approve or Reject buttons for it.
2. The approver finds that order by its new ID and approves it. The status becomes "Approved".
3. The requester sees the same order as "Approved".

I will sign in both windows myself when you ask. Show me the plan for approval first. Finish the run and write the report.

Duration: 41 s, agent steps: 14, cost (USD): 0.3321668

## Final message

Both windows are showing the "Sign in" page. Please sign in:
- **requester** window: sign in as `requester`
- **approver** window: sign in as `approver`

Tell me when you're done, and I'll check who is signed in before continuing.
