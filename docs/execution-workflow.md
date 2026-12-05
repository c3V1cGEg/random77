# Execution workflow

How a test run goes from a task to a report. The agent follows the installed `browser-testing`
skill; this page is the human view of the same process.

## 1. Prepare (once per project)

1. Copy `resources/templates/CLAUDE.md` into the tested project's root and fill it in (environments,
   roles, business rules, test data, permitted operations, evidence rules).
2. Copy `resources/templates/browser-testing.config.json` next to where you start the application
   and adjust `profiles` and `policy.allowedDomains`. Invalid configuration stops the application at
   startup with the exact field that is wrong.
3. Start the application, connect Claude Code (README), and ask the agent to install or update the
   skill: it lists `get_testing_skill` with `tools_enable` (group `skill`), compares versions
   (`mode: "version"`) and downloads the bundle only when needed. See `docs/skill-installation.md`.

## 2. Start a run

Give the agent the task (Layer 4): what changed, the acceptance criteria, requested scenarios and
any limitations. See `docs/example-prompts.md`. The agent calls `test_run_start` with the task,
environment, strategies and an initial Markdown plan, and tells you the UI link.

## 3. Approve the plan (interactive mode)

In the default `interactive` mode the plan must be approved in the UI before any browser action
that changes the application. You can approve it or request changes with a comment; the agent then
submits a new revision. A material plan change later in the run needs a new approval. `autonomous` mode skips approval; use it
only when you said so.

## 4. Execution

- The agent opens named sessions, observes the page (`browser_snapshot`), acts with element
  references from the latest snapshot, and checks results with `browser_assert`/`browser_wait_for`.
- Every action, check, screenshot and decision appears live in the UI timeline.
- Navigation outside `policy.allowedDomains` is refused. State-changing actions on
  `policy.productionDomains` are refused unless `allowProductionMutations` is set, and actions whose
  name matches `policy.destructiveNamePatterns` are always refused there. Elsewhere the skill and
  your `CLAUDE.md` decide which operations need your approval first.

## 5. Human controls

From the UI at any time:

- **Pause / Resume / Step / Stop** — the agent finishes the current operation, then waits
  (`test_run_wait_for_resume`). Step allows exactly one more operation.
- **Note** — attached to the timeline (optionally to a specific event).
- **Instruction** — delivered to the agent at its next tool call and recorded.
- **Manual intervention** — report that you changed something in a window yourself. The agent must
  re-observe and reconcile before continuing; its old element references stop working.
- **Sign-in** — see `docs/authentication.md`.

## 6. Results

- Each case ends PASS, FAIL or BLOCKED with expected and observed values and evidence.
- A FAIL is final. A retest after a fix is a new case linked to the original (`retestOf`).
- Planned cases that were not executed are listed as such, never silently dropped.

## 7. Finish and report

The agent records cleanup, calls `test_run_finish`, then `test_run_report`, which writes
`report.md` and `report.json` into the run folder (`test-runs/<suite>/<run>/`) from the recorded
timeline. The UI timeline links the evidence attached to each event; the report files are in the
run folder.

## Reconnecting

Closing Claude Code does not stop the run, the browsers or the UI. A new agent session lists
unfinished runs (`test_run_list`) and continues one with `test_run_attach`.
