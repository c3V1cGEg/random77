# Findings: service exploration (2026-12-05)

Input for the next agent. Each finding has: what I saw, how to reproduce, a proposed fix. Fix each one as a separate commit, with a test. Do not run `claude -p` or any agent.

## Status (2026-12-05)

- Fixed: A1, A2, A3, A4, B1, B4, B5, C1, C2, D1, D2, D5, D6.
- B2 partly fixed: a write validates the working tree once (the validation is cached by a stamp of paths, sizes and times). A validation of 3000 rules still takes about 230 ms. Next step: incremental validation.
- B3 partly fixed: the review reuses the cached working-tree validation. The Git calls and the base-revision validation still run each time.
- Open ideas, not started: C3, D3, D4.

## Setup that I used

- The server from `dist/` with a temporary configuration, the demo app (`examples/e2e/demo-app.mjs`), headless Chromium from `~/.cache/ms-playwright`.
- A fake knowledge repository in the scratchpad (a bare remote and a clone), with 3000 generated rules (12 MB).
- 300 runs in 10 suites, each with 30 notes; 200 runs selected for extraction.
- An MCP client script (SDK `Client` + `StreamableHTTPClientTransport`) and Playwright for the UI.

## A. Bugs

### A1. Direct load of `/knowledge` and `/scenarios/<id>` gives 404 (high)

- `src/server/http/server.ts` sends the UI shell only for `/^\/(suites|runs)(\/.*)?$/`. `App.tsx` also routes `/knowledge` and `/scenarios/<id>`.
- Repro: `curl -o /dev/null -w "%{http_code}" http://127.0.0.1:<port>/knowledge` gives 404. A browser reload on the Knowledge page shows an empty page. A link to a scenario page that you open in a new tab also fails.
- Fix: add `knowledge` and `scenarios` to the fallback regex (or share one route list between the server and `App.tsx`). Add an HTTP test for each client route.

### A2. `knowledge_review` diff leaves out new files (high)

- `reviewChanges` runs `git diff <base> --`. Git does not show untracked files. A new rule is untracked until the user runs `git add`. So the diff of a normal extraction (new rules) is empty or shows only deletions.
- Repro: on a branch, write 3 new rules with `knowledge_write`, then call `knowledge_review`. `files` lists them as `added`, but `diff` does not contain them. A move shows only the `deleted` half.
- Fix: for each untracked file in `files`, add a diff against `/dev/null` (`git diff --no-index` is not on the allowlist; build the diff text in code from the file content, or allow `git diff --no-index -- /dev/null <file>` as a read-only command). Show a move as a rename. Keep the `maxDiff` limit.

### A3. The Knowledge page shows 50 selected runs without a note (medium)

- `/api/knowledge` returns `selected.total: 200` and 50 runs. The page shows 50 rows and does not say that more exist. The user cannot remove the other 150 from this page.
- Fix: show "50 of 200" and add paging (`cursor`), or a "Remove all" action.

### A4. The outcome column of selected runs can be empty (low, to check)

- Completed runs whose only case is `NOT_RUN` show nothing in the outcome column. I did not test runs with PASS/FAIL results. Check what `listSelected` puts in `outcome`, and show the case counts when no outcome exists.

## B. Bottlenecks

### B1. A wrong locator costs the full action timeout (high, token and time cost)

- `browser_fill` with `{label: "Username"}` (the field is "User name") waits 10 s, then returns `TIMEOUT` with a generic hint. The same for `browser_click` on a name that does not exist. An agent often makes several such mistakes in a run.
- Fix: before the action, if `locator.count()` is 0 after a short wait (for example 1-2 s, while the page is not loading), return `NOT_FOUND` fast. Include up to 5 near matches (same role, similar accessible name, by case-insensitive compare and edit distance). Keep the full timeout for elements that exist but are not actionable.

### B2. Each `knowledge_write` takes about 500 ms with 3000 rules (medium)

- `applyChange` loads and validates the whole working tree before and after the change. The time grows with the repository size (about 0.16 ms per rule; 10 000 rules give about 1.7 s for each write). Parallel writes are serialized, so two clients wait for each other (the second took 970 ms).
- Fix: cache the parsed working tree by path and mtime/size, and validate only what a change can affect (the changed file, ID uniqueness, the references to and from the changed IDs).

### B3. `/api/knowledge` and `knowledge_review` take 350-430 ms each time (low)

- Both run `git status`, `merge-base`, `log`, `diff`, read the working tree and build the branch review. The Knowledge page calls it on each load and on Refresh.
- Fix: cache the branch review by (HEAD, approved revision, status output hash).

### B4. The index cache is never pruned (low)

- `<dataDir>/knowledge/index-<commit>.json` is written for each approved revision (2.4 MB for 3000 rules) and never deleted. A team that merges often fills the disk over months.
- Fix: keep the current index and the last 2-3; delete older ones at startup or after a new index.

### B5. `/api/runs` returns all runs with no paging (low)

- 300 runs give 95 KB. With thousands of runs, the suites and runs pages become slow.
- Fix: paging or a limit, like `knowledge_evidence` has.

## C. Security and policy

### C1. The agent must be able to type credentials (instruction text, medium)

- Requirement: when a form has a password field, or the agent has the credentials for a sign-in, the agent MUST be able to type them. "Sign-ins are manual" applies only to a sign-in that the user must do. The server must not restrict input into any field. Do not add such a check.
- The server already allows it (`browser_fill` into a password field returns OK). Keep this.
- Problem: the instruction texts tell the agent the opposite, so an agent refuses or stops:
  - `src/server/mcp/tools/actions.ts` (`browser_fill` description): "Never type credentials; logins are manual."
  - `resources/skills/browser-testing/references/mcp-usage.md` (Checkpoints): "Never record or type credentials."
- The user decides, in the task or the project instructions, if the agent signs in or the user signs in manually. The tools and the skill follow that decision and add no rule of their own.
- Fix: remove "never type" from both. Say instead: sign in as the user's instructions say; type credentials when the user lets the agent sign in; use a checkpoint when the user signs in manually. Keep "never record": values in password fields and values that look like credentials stay redacted in run files and replay recordings (`protectValue`, `capture.ts`). Check the token budget tests after the text change.

### C2. The local-path check refuses application routes and API paths (bug, medium)

- `checkShareable` refuses `/orders/new` and `/api/v1/orders` with "contains the local path". Routes and API paths of any length and any number of segments are allowed knowledge content.
- Fix: refuse only paths that are on the user's computer: the configured artifact root and data folder (already checked), and the user's home folder. Do not refuse a path only because it starts with `/` or has many segments. Add tests with long API paths (for example `/api/v2/customers/{id}/orders/{orderId}/items`) that must pass.

### C3. Customer data is not checked (low, idea)

- An e-mail address passes `checkShareable`. The skill forbids customer data, but the server does not check it.
- Fix (optional): warn (not refuse) on e-mail addresses and long digit sequences outside `example.*` domains.

## D. Usability and ideas

### D1. `tools_enable` refuses `"all"` (low)

- The `mcp.toolsets` configuration accepts `"all"`, but `tools_enable({toolsets: ["all"]})` gives a validation error. Accept `"all"` in the tool too (it costs a few characters of the 25 000 budget).

### D2. `checkpoint` does not say how to wait (low)

- `test_run_event` type `checkpoint` returns only `{status, seq}`. The run stays `RUNNING`. Add a short hint: wait with `browser_wait_for` on the expected state, or ask the human to press Resume.

### D3. The agent cannot search its own draft rules (idea)

- `knowledge_search` reads only the approved revision (KD5, by design). During an extraction with many new rules, the agent cannot find what it wrote on the branch. `knowledge_review` lists only IDs and titles.
- Idea: `knowledge_search` with `source: "branch"` that searches the working tree, clearly marked as not approved.

### D4. No atomic multi-file change (idea)

- Replacing a rule needs several files to change together (new rule, references in other rules, `retired-ids.yaml`). Each write must keep the tree valid, so the agent must find a valid order. Deleting a referenced rule is refused until all referrers are changed (the error lists them, which is good).
- Idea: `knowledge_write` with `action: "batch"` (up to N operations) that validates once at the end and writes all or nothing.

### D5. Search returns almost all rules for a 3-word query (low)

- `knowledge_search {query: "order discount refund"}` gave `total: 2999` of 3000 (any word matches). The ranking put good matches first, but `total` gives no signal. Consider requiring most words, or return a score and a "strong matches" count.

### D6. The Knowledge page layout with long lists (low)

- With 15 changed rules and 200 selected runs, the page is 3900 px high. The search panel is between them and hard to find. Put the search near the top, and collapse long lists (changed rules, uncommitted files, PR draft) with a count.

## What worked well

- Tool list sizes are inside the budget (core 16 100, all 24 912 characters).
- Domain policy, path traversal, duplicate IDs, broken references, secrets and run IDs are refused with clear messages.
- The unread-edit hash check works across two clients and after a user edit on disk.
- Parallel writes are serialized; a duplicate-ID race gives one OK and one INVALID.
- Knowledge reads are fast: search 4-40 ms, read with depth 3 in 3 ms, status 75 ms (670 ms with fetch and a new index).
- Run tools are fast (start 7-30 ms, events 4-10 ms); passwords do not appear in `steps.jsonl`.
