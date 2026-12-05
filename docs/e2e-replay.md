# End-to-end validation with real Claude Code: record and replay

This run checks the replay engine against a real agent:
1. Claude Code tests a two-user workflow.
2. The run is turned into a scenario. A reviewer fixes what the recorder flagged and approves it.
3. The scenario is replayed with no agent process running.

The other real-client runs are described in `docs/e2e-validation.md` (single session) and `docs/e2e-multi-user.md` (two users, restart).

> Recorded on 2026-12-04/05 with a script that drove Claude Code and played the human. That script has been removed: agent runs are done by a person (`docs/manual-testing.md`). The results below are kept as a record and as test fixtures.

## Setup

- **Agent:** Claude Code 2.1.332, one process per turn. The skill is installed into the project by `npx browser-testing install-skill`.
- **Application under test:** `examples/e2e/demo-app.mjs` with the approval workflow from the multi-user run. Orders created by `requester` start as "Pending approval"; only `approver` can approve them.
- **Profiles:** `requester` and `approver`, `maxSessions: 2`.
- **Prompt and project rules:** `examples/e2e/replay/prompt.md` and `examples/e2e/replay/project-CLAUDE.md`. There is one case, TC-01:
  1. the requester creates an order;
  2. the approver approves it, found by its new ID;
  3. the requester sees "Approved".
  The rules ask for generated item names, a captured order ID and semantic targets ("Recording for replay").
- **Scripted human (removed since):**
  - During the agent's run, it approves the plan in the UI and signs in each window that shows the login page.
  - It puts each profile's window in its own half of the screen first, and types only after checking that the keyboard focus is in that window.
  - Afterwards, in the replay phase, it acts as the person who records and replays the run, through the same HTTP API the UI uses:
    1. creates the scenario from the finished run;
    2. reviews the gaps and saves a new revision;
    3. approves it and runs the preflight;
    4. starts the replay and confirms its checkpoints;
    5. compares the replay with the source run and writes the report.

## Result (`examples/e2e/results-replay/`)

| Step | What happened | Evidence |
|---|---|---|
| Agent run | 3 turns, about 3 minutes. The agent created ORD-1004, the approver approved it, and the requester saw "Approved". It recorded TC-01 as **FAIL**: two identity checks it wrote used a wrong locator (a paragraph inside a paragraph), and it said so in the report. All business checks passed. | `source-run/report.md`, `agent-turn-*.md` |
| Scenario r1 | 2 cases (setup with the two sign-in checkpoints, TC-01), 18 steps, 4 events left out: the two identity checks that failed, and two that were blocked before the agent attached. **3 gaps `VALUE_IN_TARGET`**: steps that named the row by the recorded order ID "ORD-1004" rather than the captured variable. | `scenario/scenario-r1.json` |
| Review, r2 | The reviewer changed those 3 steps to check the status cell of the row that holds the captured `orderId`. No open gaps remained, and r2 was approved. | `scenario/scenario-r2.json` |
| Preflight | Every check passed. Cleanup was a warning: the scenario has no cleanup, and the demo application cannot delete orders. | `preflight.json` |
| Replay | **3 seconds, no agent process.** Both checkpoints were confirmed with a note. The replay created **ORD-1005** with a newly generated item name, captured its ID, and checked that the requester has no Approve or Reject buttons. The approver found the row by the captured ID and approved it, and the requester saw "Approved". Result: **setup PASS, TC-01 PASS**. | `replay-events.json`, `replay-run/` |
| Comparison | setup is *inconclusive*, because the source run has no result for it. TC-01 is *not comparable*: 5 checks of the source are not in r2 (the 2 failed identity checks and the 3 replaced row checks), and r2 adds 3. No fix is claimed. | `comparison.json` |
| Report | Written by `POST /runs/:id/report`. It shows the scenario, revision r2 with its hash, the source run, every step with its locator, the generated data redacted together with seed, clock and namespace, and the checkpoints with the human's note. | `replay-run/report.md`, `replay-run/report.json` |

## Findings

1. **The recorder flags a recorded ID used inside a target** (`VALUE_IN_TARGET`). This happened in every attempt, so reviewing a draft is not a formality. The harness fixed the pattern it understood (a row named by the ID, checked for a status text). A person would make the same edit on the scenario page.
2. **A check against a generated value.** In an earlier attempt, the agent asserted that the order's row contains the item name it had generated. The recorder kept that name as a literal, so a replay would compare with the old name. **Fixed:** the recorder now adds a step that reads a generated value back from its field, and later steps compare with that variable. The readback is dropped when nothing uses it (`tests/unit/scenarioRecorder.test.ts`).
3. **Harness:** in an earlier attempt, the scripted human typed the requester's credentials into the approver window. Without a window manager, a click meant for one Chrome window landed in the other. The agent saw "Signed in as requester" in the approver window and refused to act as the wrong user: it blocked the case and did not approve. Fixed in the harness at the time (separate window positions, and a focus check before typing).
4. **The comparison does not claim regressions or fixes after a reviewer changes checks.** That is intended (R7). A replay of the same revision is comparable with this one.

## Not covered by this run

- **Interruptions during a replay:** pause, step, stop, a restart mid-replay and uncertain mutations. Covered by `replay-control.test.ts` and `replay-recovery.test.ts`.
- **Checkpoints that need real manual work:** the windows were already signed in, so the checkpoints were confirmed at once. Covered by `replay-checkpoint.test.ts` and `ui-browser-replay.test.ts`.
- **Windows and macOS:** see task T27.
