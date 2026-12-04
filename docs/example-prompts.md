# Example testing prompts

Runtime task input (Layer 4) given to Claude Code in the tested project. The project's `CLAUDE.md`
supplies environments, roles and rules; the installed skill supplies the method. Keep prompts about
*what* to test.

## Feature check with acceptance criteria

```text
Test the new "Duplicate request" button on the request detail page in the test environment.

Acceptance criteria:
1. A requester can duplicate their own draft or submitted request.
2. The copy is a new draft titled "Copy of <original title>", with the same lines and amounts.
3. Attachments are not copied.
4. The button is hidden for requests of other users.

Use the requester session. Cover the happy path, the hidden-button case, and a request with
50 lines. Show me the plan before you start.
```

## Bug fix verification with regression

```text
Ticket PAY-1432 is fixed: amounts with more than two decimals were rounded up instead of half-even.
Verify the fix on staging (read-only: use the existing request QA-FIXTURE-17) and run a short
regression on amount entry: boundaries 0, 0.005, 0.015, 999 999.99 and an empty value.
Record expected and observed values for each.
```

## Multi-user approval flow

```text
Test the two-level approval for requests above 5 000 EUR in the test environment.
Sessions: requester, approver, admin. I will sign in each window when you ask.

Scenarios:
- 4 999.99 EUR needs one approval; 5 000.01 EUR needs two.
- The requester cannot approve their own request (try with the requester session; expect it blocked).
- A rejected request returns to the requester with the comment visible.

Verify the signed-in user before every approval. Clean up the requests you create.
```

## Form validation (negative and boundary)

```text
Run negative and boundary tests on the "New supplier" form in local.
Focus on VAT number, IBAN and e-mail. Skip the address autocomplete (known flaky, PAY-1500).
Do not submit valid suppliers more than twice.
```

## Exploratory session with a time box

```text
Do a 30-minute exploratory session on the reporting dashboard in test as the admin. Look for
broken filters, inconsistent totals between the table and the chart, and console errors.
Write charter notes as you go and report findings as defects only when you can reproduce them.
```

## Continue an interrupted run

```text
Continue the run "Duplicate request" from yesterday. I fixed the test data that blocked case 3.
```

## Install or update the skill

```text
Check whether the browser-testing skill is current and install or update it in
.claude/skills/browser-testing if needed. Keep my local changes.
```
