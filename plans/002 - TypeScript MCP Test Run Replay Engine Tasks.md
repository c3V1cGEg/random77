# Tasks — 002 TypeScript MCP Test Run Replay Engine

Source plan: [002 - TypeScript MCP Test Run Replay Engine Implementation Plan.md](./002%20-%20TypeScript%20MCP%20Test%20Run%20Replay%20Engine%20Implementation%20Plan.md). Section references (§) point to that plan. Phase 1 is [001](./001%20-%20TypeScript%20MCP%20Playwright%20Browser%20Testing%20Implementation%20Plan.md).

## Working rule — mandatory

When implementing these tasks, after finishing **each** task:

1. Mark the task done in this file right away (`- [ ]` → `- [x]`).
2. Commit the task's changes together with this file update in one commit. The commit message describes the change; it must not contain task IDs (T01, T02, …) or any Claude/AI attribution lines.
3. Push the commit to the repository (`origin`) before starting the next task.
4. Never start Claude Code or another agent (`claude -p`, an agent harness, a script that runs one) to verify a task: each run uses the user's usage budget. A check that needs a real Claude Code client is a manual step for a person (`docs/manual-testing.md`); say what to check and leave it to them.

Do not batch several tasks into one commit, and do not mark a task done until its "Done when" is verified (type-check, build and the relevant tests run).

Order: M0–M2 give a working single-session deterministic replay and have priority. M3–M5 complete the plan's initial scope. M6 (adaptive repair) starts only after M0–M5 meet the acceptance criteria (§7, §11.6).

---

## Evaluation against the current code (Phase 1)

**Reusable as is**

- One Node.js application with the serialized browser scheduler (`src/server/execution/scheduler.ts`), the run-control gate (`gate.ts`), Pause/Step/Stop, plan approval and instructions (`src/server/runs/manager.ts`). Replay can run through the same `execute()` path (`src/server/mcp/tools/runtime.ts`) as agent tool calls, so admission, dialogs, `UNCERTAIN` handling and event recording apply unchanged.
- Sessions per profile and role, profile locks, restart and reopen (`sessionManager.ts`, `run-restart`), dialogs suspended as `DIALOG_PENDING`.
- Run folders, `steps.jsonl` timeline, report generation from recorded events, suites, the Suites → Runs → Run UI with live timeline and controls, and loopback/CSRF/token security.
- Semantic targets: role+name, label, testId, text, placeholder, with `AMBIGUOUS_TARGET` instead of a guessed first match (`src/server/browser/locators.ts`).
- `browser_assert` with explicit checks (text, value, count, url, title, dialog, …) and `browser_wait_for`.
- Redaction (`src/server/security`), domain, production and destructive-action policy.
- Recorded real-client runs (kept as a record; agent runs are manual from now on) to use as test fixtures: `examples/e2e/results/run`, `examples/e2e/results-multi/run`.

**Gaps that replay needs**

| Gap | Where it shows | Task |
|---|---|---|
| Action and assertion events store only a human summary (`fill label "Quantity" [requester/p1]: OK`), not the tool arguments. Fill values are not recorded at all. | `steps.jsonl` of the recorded runs | T02 |
| Agents mostly target snapshot refs (`e12`). A ref is only valid for one snapshot and cannot be replayed. | `TargetSchema.ref` | T02 |
| No container scope ("the Approve button in the row that contains `orderId`"). Only `nth`, which is positional and which §4 avoids. | `TargetSchema` | T03 |
| No way for the agent to declare a captured value, a dynamic input or a manual checkpoint while recording. | MCP tool list | T04 |
| No CSS fallback target. §4 allows stable CSS as the last resort; Phase 1 deliberately has none. | `TargetSchema` | T01 decides, T03 implements if accepted |
| Lifecycle: Phase 1 has `lifecycle` (active, interrupted, stopped, completed) and `control` (RUNNING, PAUSE_REQUESTED, PAUSED, STOPPED, REPLAN_REQUIRED). §7 suggests a separate list (CREATED … WAITING_FOR_MANUAL_CHECKPOINT …). | `src/shared/status.ts` | T01 maps them; T10, T17 |
| The run holder is always an MCP client; the actor set is agent, human, server. A replay executor needs to hold a run and appear as its own actor. | `RunManager.attach`, `ActorSchema` | T10 |
| No secret store. §5 wants environment/secret references "resolved through approved configuration". | `src/server/config/schema.ts` | T01, T12 |
| Runs have `resumeOf` but no link to a source run or scenario. | `RunRecordSchema` | T10 |

---

## M0 — Decisions and recording contract (§3, §11.1, §13)

- [x] **T01** Decide the open points of §13 and record them in `docs/replay-decisions.md`: scenario format (JSON, validated by a zod schema, `schemaVersion: 1`); expression grammar for inputs and captures (structured JSON objects, not a string language); how the agent annotates intent while recording; where scenarios live (proposal: `<artifactRoot>/scenarios/<suite>/<scenario>/r<n>.json`); how §7's states map onto Phase 1 `lifecycle` and `control`; whether CSS fallback targets are allowed; how secret references are resolved (proposal: names of environment variables allow-listed in the configuration, never values in files); how scenario revisions are approved.
  Done when: the decisions file is committed and referenced by the later tasks.
- [x] **T02** Structured action records, as an additive Phase 1 change (§3, §13 "forward-compatible event schema"): every `action` and `assertion` event gets `data.intent` with the tool, a semantic target and the arguments. A ref target is resolved at execution time to a semantic descriptor (role and accessible name, label or test ID from the snapshot), stored next to the ref. Fill values are stored only when the field is not sensitive (password fields and redaction matches are stored as `redacted`). Old runs stay valid.
  Done when: tests show each mutating tool and each assertion writes a structured intent; ref targets carry a semantic descriptor; no secret reaches `steps.jsonl`.
- [x] **T03** Container-scoped targets: `within` (a parent target, optionally filtered by text, e.g. a `row` that contains a value) for all element tools. Ambiguity is still refused. CSS fallback if T01 accepts it.
  Done when: tests on the table fixture pass with reordered rows and with several rows of similar content; an ambiguous scoped target returns `AMBIGUOUS_TARGET`.
- [x] **T04** Recording annotations for the agent: capture a value into a named variable (from text, input value or URL, with a validation pattern); declare an input as fixed, generated or a parameter; mark a manual checkpoint with the expected state to continue. As `test_run_event` types or small tools, decided in T01. Update the skill's recording guidance and its version.
  Done when: tools and events are tested; the skill bundle round-trips; the skill text tells the agent when to annotate.
- [x] **T05** Scenario schema in `src/shared/scenario.ts`: stable suite, scenario, case and step IDs, schema version, source run, skill version, environment requirements, roles and their sessions, data definitions, variables, steps with an allow-listed operation set (navigate, click, fill, select, press, wait, assert, capture, switch session, screenshot, checkpoint), checkpoints, cleanup policy. `ScenarioValidator` rejects unknown operations, ref-only targets, positional targets unless confirmed, script or unsafe paths, and literal secrets. Migration entry point per schema version.
  Done when: unit tests cover valid scenarios and each rejection.

## M1 — Creating and storing scenarios (§3, §9)

- [x] **T06** `ScenarioRepository`: scenarios per suite with immutable revisions, path confinement, list and read; a replay run references the exact revision it used.
  Done when: unit tests cover create, new revision, read, list, path traversal refusal; existing revisions cannot be overwritten.
- [x] **T07** `ScenarioRecorder`: build a draft scenario from a finished run's timeline. Only successful actions and assertions become steps; failed and partial ones are left out and listed. Interventions become checkpoints. Missing semantics, unknown targets and unresolved variables are listed as gaps. Runs recorded before T02 give a best-effort draft with gaps, never a claim of replayability.
  Done when: tests with fixture runs (one with full intent, the two recorded e2e runs without it) produce the expected drafts and gap lists.
- [x] **T08** Create and approve scenarios through MCP and HTTP: create a draft from a run, read gaps, submit a revision, approve it. A draft with open gaps cannot be approved for replay.
  Done when: integration tests cover the MCP and API paths with the existing security checks.

## M2 — Deterministic single-session replay (§4, §7, §11.2)

- [x] **T09** `LocatorResolver`: semantic target → locator, strict uniqueness, bounded waiting for the expected state, diagnostics and a screenshot when a target is missing or ambiguous. No first-match choice, no coordinates.
  Done when: tests pass for reordered rows, a changed viewport, a missing target and an ambiguous target; the last two never click.
- [x] **T10** `ReplayEngine` core, no LLM: a replay creates a new run in the same suite (`replayOf`, `scenarioId`, `scenarioRevision`, mode `replay`), holds the run as an internal client, executes steps through `execute()` and the gate, records events with actor `replay`, and sets case results from its own assertions. The source run is not touched.
  Done when: a single-session fixture scenario replays to a new linked run with correct PASS and FAIL results; the source run folder is byte-identical before and after.
- [x] **T11** Error classification without blind retries: a failed step fails or blocks its case with diagnostics; `UNCERTAIN` pauses the replay with reconciliation required; no side-effecting step is retried; all waits are bounded.
  Done when: tests cover a failing assertion, a missing target, a timeout after input and a dialog during replay.

## M3 — Test data, variables, preflight and cleanup (§5, §11.3)

- [x] **T12** `TestDataProvider`: literal values; generated unique names, email addresses and IDs within a run namespace; relative dates with an explicit time zone and rule; run parameters; secret references per T01. Reproducible mode with a recorded seed and reference clock. Realized non-sensitive values and generator versions are recorded; secrets are never persisted.
  Done when: unit tests cover each kind, fixed boundary values stay unchanged, and redaction holds in events and reports.
- [x] **T13** `VariableStore` and captures: a capture comes from a verified source and is validated before use; variables are scoped to the run or a case and shared across sessions only when declared; a missing or invalid capture blocks the steps that depend on it; old run values are never used.
  Done when: tests cover a valid capture, an invalid one blocking dependents, and cross-session sharing.
- [x] **T14** Preflight: required parameters, allowed environment (`policy.allowedDomains`, production rules), role-to-profile mapping and profile availability, data creation and cleanup policy, open gaps. One preflight result used by MCP, API and UI.
  Done when: tests cover each refusal and a clean pass.
- [x] **T15** Safe cleanup and collisions: only data created by the current run and marked as owned is cleaned up, as recorded `cleanup` events; generated values that collide are regenerated with bounded retries.
  Done when: tests show cleanup touches only the run's own data and collisions are retried within the bound.

## M4 — Multi-session, checkpoints, run control, recovery (§6, §7, §11.4)

- [x] **T16** Multi-session replay: sessions opened per role mapping, steps routed to their session, variables shared explicitly. The requester creates a record, the approver finds it by the captured ID, the requester checks its status.
  Done when: an integration test with the approval fixture passes; events are attributed to the right session.
- [x] **T17** `CheckpointManager`: the replay stops at each checkpoint with its original instructions, keeps the browsers open, and continues only after the human confirms with a note. Before continuing: refs invalidated, fresh snapshot, role and postconditions checked, new variables captured; the intervention is recorded in the new run.
  Done when: tests cover a checkpoint passed, a failed postcondition, and a new variable supplied at a checkpoint.
- [x] **T18** Run control during replay: Pause, Step and Stop with queued and in-flight operations, reusing the gate; waiting for the human happens outside the browser queue.
  Done when: race tests like `run-control-races.test.ts` pass for a replay.
- [x] **T19** Interruption and recovery: the replay position is persisted; after a crash or restart the replay is interrupted and continues only after reconciliation; uncertain mutations are never retried automatically.
  Done when: tests cover a restart mid-replay and a crash during a mutation.

## M5 — UI, comparison, reports, security, documentation (§8, §9, §10, §11.5, §12)

- [x] **T20** Replay HTTP API: preflight, start with parameters, status, control (the existing run control), scenarios and revisions. Same loopback, Host/Origin and JSON-only mutation rules.
  Done when: API tests including the security checks pass.
- [x] **T21** UI: "Replay" on an eligible run or scenario revision; preflight view (source run, revision, environment, roles, data settings, checkpoints, risks, gaps) with parameters and confirmation; replay label and source link in the run list; checkpoint panel with confirm and note; generated data shown redacted; blockers shown as actionable.
  Done when: UI tests and a browser UI test pass.
- [x] **T22** `RunComparator`: case and step comparison of source and replay (fixed failures, new failures, skipped checks, revision changes, interventions), only where assertions and preconditions are equivalent. API and UI view.
  Done when: tests cover equivalent and non-equivalent cases; no regression is claimed for non-equivalent ones.
- [x] **T23** Replay report: source and new run, scenario revision, environment, actual steps, expected versus observed, generated data, locators, checkpoints, cleanup. Built from recorded events without rerunning.
  Done when: report tests pass; source artifacts are unchanged.
- [x] **T24** Security for replay: refuses prohibited URLs, unauthorized roles, invalid operations, unsafe paths and secrets in scenario files; scenario text and notes are data, never code. Extend `docs/security.md`.
  Done when: a security test suite like `security-e2e.test.ts` passes for replay.
- [x] **T25** Documentation and acceptance: `docs/replay.md` (recording guidance, scenario format, running a replay, limits), an acceptance checklist for §12 with evidence, and a manual real-client check run by a person (`docs/manual-testing.md`): Claude Code records the approval workflow, a scenario is created and approved, and it is replayed without an LLM.
  Done when: documents committed; the checklist lists anything not met.

## M6 — Later

- [x] **T26** Adaptive replay (§7): after a deterministic failure, Claude Code gets the step intent, a fresh snapshot and diagnostics over MCP and proposes a repair; the human approves it in the UI; it is saved as a new scenario revision and recorded separately. Never replaces failed assertions, skips checks or broadens permissions. Start only after M0–M5 meet the acceptance criteria.
- [ ] **T27** Verify replay on Windows and macOS (§12). Same hardware need as Phase 1's cross-platform task.

---

## Review notes (found while deriving tasks)

- **R1 — Phase 1 recording change.** §3 says a small recording-contract change may be needed and should be agreed separately. T02 is that change. It only adds fields to event `data`, so existing runs, reports and the UI keep working. It should be approved before M1 starts.
- **R2 — Refs are not replayable.** Most targets in the recorded runs are snapshot refs. Without T02's semantic descriptor, almost no existing run can become a scenario. Runs recorded before T02 are best effort only (§3).
- **R3 — Positional targets.** Phase 1 allows `nth`. Scenarios should refuse it unless the step is confirmed; T03's `within` replaces most uses.
- **R4 — Two state models.** §7's lifecycle list overlaps Phase 1's `lifecycle` plus `control`. Mapping them (T01) avoids a second state machine; only a checkpoint wait state is new.
- **R5 — One executing run.** Phase 1 executes at most one run at a time. A replay holds its run like an agent, so an agent run and a replay cannot execute at the same time. This matches §7's "prevent concurrent conflicting use", but it should be stated.
- **R6 — Secrets.** Phase 1 has no secret store, by design. T01 must choose a mechanism that keeps values out of scenario files and timelines.
- **R7 — Cross-platform acceptance.** §12 asks for Windows and macOS verification; this needs the same hardware as Phase 1's open cross-platform task.
- **R8 — External link.** The plan's status line links Phase 1 through a chatgpt.com URL; it was replaced with a relative link to the plan file.
