Test the order management in Demo Orders (local environment) with the browser-testing skill.

Acceptance criteria:
1. A new order needs an item and a whole-number quantity from 1 to 99; anything else is rejected with an error message and no order is created.
2. Cancelling an open order asks for confirmation. Dismissing the confirmation keeps the order open; confirming changes its status to Cancelled.

Cover the happy path, the quantity boundaries (0, 1, 99, 100) and both confirmation outcomes. Use one session, `tester`. I will sign in myself when you ask. Show me the plan for approval first. Finish with the report.
