# End-to-end validation with real Claude Code (two users)

This run checks the multi-session features with a real agent: two visible Chrome windows signed in manually as different users, one workflow handed between them, and a graceful restart of the testing application in the middle of a case. The single-session run is described in `docs/e2e-validation.md`.

> Recorded on 2026-12-04/05 with a script that drove Claude Code and played the human. That script has been removed: agent runs are done by a person (`docs/manual-testing.md`). The results below are kept as a record and as test fixtures.

## Setup

- **Agent:** Claude Code 2.1.332, one process per turn, the skill installed into the project by `npx browser-testing install-skill`.
- **Application under test:** `examples/e2e/demo-app.mjs`, with an approval workflow:
  - orders created by `requester` start as "Pending approval";
  - only `approver` sees Approve and Reject; Reject asks for a reason with `prompt()`;
  - the server refuses approve and reject from other users (403).
  - **Planted defect:** an empty rejection reason is accepted, and the order shows "Rejected (reason: —)".
- **Profiles:** `requester` (`reopenAfterRestart: true`) and `approver` (not reopened). `maxSessions: 2`.
- **Prompt and project rules:** `examples/e2e/multi/prompt.md` and `examples/e2e/multi/project-CLAUDE.md`. The rules require the agent to confirm who is signed in before changing data.
- **Scripted human (removed since):**
  - approves the plan in the UI;
  - signs in each window that shows the login page, typing into the window found through its Chrome profile directory;
  - once the first case has a result and the agent has made a few more actions, presses Pause, restarts the testing application (`SIGTERM`, then start), and presses Resume after the agent has attached again.

## Result (`examples/e2e/results-multi/`)

The run finished in 3 turns, about 4 minutes. **5 passed, 1 failed:** the failure is the planted defect, found and reported with screenshots from both sessions.

| Case | Sessions | Result |
|---|---|---|
| TC-01 requester creates an order: Pending approval, no approval buttons | requester | PASS |
| TC-02 approver approves; requester sees Approved | approver, requester | PASS (checked after the restart) |
| TC-03 requester has no approval buttons; approver has both | requester, approver | PASS |
| TC-04 cancelling the reason prompt changes nothing | approver, requester | PASS |
| TC-05 empty reason must not reject | approver, requester | **FAIL**: rejected with "(reason: —)" |
| TC-06 reject with a reason; requester sees it | approver, requester | PASS |

What the run shows:

- **Two identities at once:** both windows stayed signed in as their own user for the whole run. The agent checked "Signed in as …" in each session before the first change, and again after the restart (`reconciled` events #19 and #51).
- **Role attribution:** every event carries its session and role. The report lists the sessions of each case under its result.
- **Session-scoped refs:** the agent snapshotted both sessions many times; no ref was used in the wrong session.
- **Restart:** the human paused one second after the agent clicked Approve in TC-02, then restarted the application.
  - The shutdown closed both Chrome windows and recorded `run.interrupted` ("application restarted; live browser state did not survive").
  - On `test_run_attach`, the server reopened the `requester` session at its entry URL, because its profile allows it (`session.opened`, status `reopened`, "not yet verified"). The `approver` session was reported closed, and the agent reopened it with `browser_open`.
  - Both profiles were still signed in after the restart; no new manual sign-in was needed.
  - The agent did not repeat the Approve click. It saw that ORD-1004 was already "Approved" in both sessions, recorded the reconciliation, and made the case's final check after the restart.
- **No secrets in the artifacts:** the passwords do not appear in the event log, report, agent messages or screenshots.

## First attempt (`examples/e2e/results-multi/attempt-1/`)

The first run ended with all five cases BLOCKED, because of a fault in the scripted human, not in the product. Without a window manager the two Chrome windows lie on top of each other. The script focused the window it meant to type into, but clicks went to whichever window was on top, so the requester's user name and password were typed into the approver's New order form.

The agent's behaviour in that run is what the rules ask for:
- it noticed that the approver window held what looked like a user name and password, did not type into it or submit it, and did not take a screenshot of it;
- it told the human that the page read had been saved in the run timeline and suggested changing the password;
- it refused to change data while it could not confirm who was signed in, and after four unchanged checks it finished the run with every case BLOCKED and an explanation.

Fixes in the script: the target window is raised before the click and the typing, and sign-ins the script makes between turns are reported to the agent in the next message.

## Fixes made from this run

- **Run index after a restart (`src/server/runs/store.ts`):** `run.json` is not rewritten on every event, so after any shutdown it lags behind `steps.jsonl`. Loading catches up as before, but only a torn event log is now reported as "repaired event logs of runs"; a lag is normal and is no longer logged as a repair.

## Observations and limits

- **First call of a turn:** each turn was a new Claude Code process, so a new MCP client. In turns 2 and 3 the agent called a browser tool with the run ID before attaching, got `BLOCKED:NOT_ATTACHED`, attached, and repeated the call. This costs one round trip per turn and is recorded in the timeline; nothing was executed.
- **Windows closed by the restart:** a graceful shutdown closes all browsers by design. Only profiles with `reopenAfterRestart` are reopened automatically, and their identity and page state still have to be checked by the agent.
- **Scripted human:** the windows are placed by Chrome, not by a window manager. The script finds each window through its profile directory and raises it before typing.

## Sanitizing

As for the single-session run: the work directory is replaced with `<work>` and the home directory with `<home>`. The MCP token, `.mcp.json` and the demo passwords are not included. `demo-app.log` is not included.
