# End-to-end validation with real Claude Code (single session)

This is a full run with a real Claude Code client (2.1.332, `claude -p`) against the browser-testing server. A scripted human plays the tester. They approve the plan in the UI, sign in by typing into the visible browser window, and pause and resume the run from the UI. Everything is in `examples/e2e/`, and the sanitized artifacts of the recorded run are in `examples/e2e/results/`.

## Setup

| Part | What it is |
|---|---|
| `demo-app.mjs` | "Demo Orders": login form, order list with "Cancel" buttons that open a `confirm()` dialog, and a new-order form. It contains a deliberate defect: quantity 100 is accepted (the rule is 1–99). |
| `project-CLAUDE.md`, `prompt.md` | The project instructions (filled-in template from `resources/templates/CLAUDE.md`) and the request: acceptance criteria with boundaries 0, 1, 99, 100 and the cancel confirmation. |
| `run.sh` | Builds a temp project, starts the demo app and the server, writes the MCP config and installs the skill (`get_testing_skill` bundle + reference installer), then runs the human. |
| `human.py` | The scripted human. It drives Claude Code turn by turn. In parallel it watches the run through the UI API: it approves plan revisions, signs in when the visible window shows the login page, and pauses the run once actions have started, then adds a note and resumes. |

To run it you need Xvfb, Claude Code logged in, and a Python with `python-xlib` for the X input events:

```sh
npm run build
PYTHON=/path/to/python xvfb-run -a -s "-screen 0 1600x1000x24" examples/e2e/run.sh /tmp/e2e-work
```

## What happened (recorded run, `results/human-log.md`)

1. **Plan and approval:** the agent read the skill and the project's CLAUDE.md, started a run and published a plan with 7 cases (`results/run/plan.r1.md`). It then stopped and asked for approval. The human approved revision 1 in the UI.
2. **Manual login:** the agent opened the `tester` session and asked the human to sign in. The human typed the credentials into the visible window. The agent never saw or handled them. The agent then checked "Signed in as tester" before it changed anything.
3. **Step-by-step testing:** 27 actions, 17 assertions and 8 screenshots, each recorded as an event (`results/run/steps.jsonl`).
4. **Dialog:** "Cancel ORD-1002" opened a `confirm()` dialog that was dismissed (the order stayed Open, also after a reload). "Cancel ORD-1004" opened a dialog that was accepted (only that order became Cancelled). The events show both `dialog.opened` and `dialog.resolved`.
5. **Pause/resume:** the human pressed Pause in the UI. The run reached PAUSED at the next operation boundary. The human added a note and pressed Resume. The agent re-checked the order list before it continued, and said so in its summary.
6. **Finish and report:** 6 passed and 1 failed. TC-05 found the planted defect: quantity 100 was accepted and created ORD-1007. The report (`results/run/report.md`) gives the steps to reproduce, the failed assertions, the agent's defect entry with a screenshot, the leftover test data and the control transitions.
7. **Skill:** it was installed from the server's bundle (`results/skill-install.json`, `browser-testing@1.0.0+156bc8a32572`), and Claude Code loaded it as the `browser-testing` skill.

Each `claude -p` turn is a new process, so it is also a new MCP session. A Claude Code process that exits drops its connections without sending a session DELETE. Before the fix below, every new turn found the run still attached to the previous process and got `ATTACHED_ELSEWHERE`. The agent then (correctly) asked before taking over.

## Instruction from the tester (second recorded run)

The scripted human was later extended: during the pause it also sends an instruction, "Before you start the next case, take a screenshot of the current order list and name it 'orders-after-pause'." The same scenario was run again with Claude Code 2.1.332. The timeline (`steps.jsonl`) shows:

| seq | Event | Actor |
|---|---|---|
| 22 | `control` pause → PAUSED | human |
| 24 | `note` "Paused briefly to watch the order list…" | human |
| 25 | `instruction.queued` | human |
| 26 | `instruction.delivered` | server |
| 27 | `control` resume → RUNNING | human |
| 28 | `instruction.acknowledged`: "Will take a screenshot of the current order list named 'orders-after-pause' after resume, before starting TC-02." | agent |
| 36 | `screenshot` `screenshots/orders-after-pause-tester-p1.png` | agent |
| 37 | `note` "Instruction … fulfilled: order list screenshot taken before TC-02." | agent |

The result was again 6 passed and 1 failed: the planted quantity defect stayed a failure.

## Fixes made from this run

- **Disconnect detection (`src/server/mcp/endpoint.ts`):** when a client's last open event stream closes and the client sends nothing for `disconnectGraceMs` (default 15 s), its session is closed. This is logged as "dropped its event stream and went quiet". The run is then marked interrupted with the reason "disconnected", so it can be attached again without a takeover.
- **Attach waits for a releasing holder (`src/server/mcp/tools/runs.ts`):** if the holder of a run is inside that grace period, `test_run_attach` waits for the release, up to the remaining grace plus 2 s, instead of failing. A holder that is still connected is refused at once, as before. In the recorded run the agent reattached in turns 2 and 3 without a takeover.
- Tests: `tests/integration/mcp-disconnect.test.ts`.

## Observations and limits

- **Duplicate defect entries:** the report lists the one defect three times. There are two entries for the failed assertions that showed it, and one for the agent's own defect entry. This is consistent but noisy. The agent pointed it out itself.
- **Browser:** the browser was Playwright's Chromium in Xvfb, not Google Chrome on a desktop (see R5 in the task list). Validating with real Chrome, SSO/MFA and window focus on Windows/macOS is still open.
- **The human was scripted:** sign-in used real X keyboard and mouse events in the visible window. That exercises the "manual login" path, but no real person reviewed the plan.
- Cost of the recorded run: 3 turns, 108 agent steps, about 3.5 minutes.

## Sanitizing

The MCP token, `mcp.json` and the demo credentials are not in the artifacts. Local paths are replaced with `<work>`. `app.log` contains only connection and dialog lines.
