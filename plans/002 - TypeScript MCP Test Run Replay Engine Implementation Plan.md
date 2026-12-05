**Status:** Draft — Phase 2, after implementation and acceptance of the [TypeScript MCP Playwright Browser Testing Implementation Plan](./001%20-%20TypeScript%20MCP%20Playwright%20Browser%20Testing%20Implementation%20Plan.md). This is a separate extension, not a replacement for the Phase 1 plan.

**Task tracking — mandatory:** Implementation work is broken down in [002 - TypeScript MCP Test Run Replay Engine Tasks.md](./002%20-%20TypeScript%20MCP%20Test%20Run%20Replay%20Engine%20Tasks.md). When implementing the tasks, after finishing each task: (1) mark it done in the tasks file right away, (2) commit that task's changes together with the tasks file update, with a commit message that describes the change and contains neither task IDs (T01, T02, …) nor Claude/AI attribution, and (3) push the commit to the repository before starting the next task.

# 1. Objective and scope

Implement a reusable TypeScript Replay Engine that turns agent-driven browser test runs into versioned, parameterized test scenarios and executes them again against an authorized environment. Each replay creates a new Test Run under the same Test Suite, linked to its source run and scenario version. Preserve the original execution, results, notes and evidence unchanged. Replay is not coordinate-based screen recording or blind repetition of historic MCP requests.

Initial scope: deterministic execution of recorded semantic actions, explicit assertions, generated test data, runtime variable bindings, multiple named browser sessions, manual checkpoints, and integration with the existing Test Runs web UI and timeline. Adaptive, agent-assisted repair is a later capability; it must not silently change test intent.

# 2. Prerequisites and architectural integration

Phase 1 must provide the shared asynchronous browser-operation scheduler, browser session manager, security policies, run-control gate, persistent timeline, artifact directories, native testing skill and local React/TypeScript Test Suites / Test Runs UI. Replay extends the same Node.js application, shared TypeScript contracts and existing Playwright integration; no separate service, runtime or second browser automation stack. Initial implementation and verification take place on an ordinary unrestricted computer; corporate deployment validation follows later.

Proposed components: `ScenarioRecorder`, `ScenarioRepository`, `ScenarioValidator`, `ReplayEngine`, `LocatorResolver`, `TestDataProvider`, `VariableStore`, `CheckpointManager`, and `RunComparator`. Schedule browser work through the same serialized asynchronous browser-operation scheduler and run-control gate as interactive testing. Keep scheduling, waits for human decisions, and UI/event handling outside the browser-operation queue.

# 3. Recording and scenario representation

Record the intent of each relevant action and assertion during the original agent-driven run, in addition to its actual result in the immutable execution timeline. Maintain a separate versioned, machine-readable scenario (e.g. JSON) with stable suite, case and step IDs, schema version, source run ID, skill version, environment requirements, role/session mappings, data definitions, preconditions, expected outcomes and cleanup policy. Store the scenario alongside or referenced by the run artifacts; preserve an immutable revision for each replay.

Use a typed, allowlisted operation model: navigate, locate, click, fill, select, press, wait, assert, capture value, switch session (page/tab targeting only if later supported), capture evidence and manual checkpoint. Each action includes its semantic target, input expression, expected effect when applicable, bounded timeout, dependencies, and session identity and optional page/tab identity. Runtime snapshot references, historic element handles, timestamps, screenshots and raw tool logs are evidence, not executable selectors. Record both intent and execution separately so unsuccessful or partial actions are not presented as successful reusable steps.

Require the agent to identify dynamic values and capture rules explicitly when recording. Post-run conversion from legacy logs is best effort only: flag missing semantics, unknown targets, unresolved variables and incomplete manual interventions for review. Do not claim that every Phase 1 run is automatically replayable. A small recording-contract change may need to be introduced before Phase 1 is finalized; agree that separately rather than changing the Phase 1 plan here.

# 4. Semantic targeting and locator resolution

Use Playwright Node.js locators that identify elements by meaning. Prefer stable application-provided test IDs when available and appropriate, otherwise role plus accessible name, label, scoped visible text, and stable CSS as a fallback. Avoid positional indexes, generated DOM IDs, brittle XPath and raw coordinates by default. Store selector type, value or variable expression, frame and container scope, uniqueness expectations and relevant preconditions.

Example: locate the row containing the current run's `orderId` (captured after creation), then find the Approve button inside that row. The locator must still select the intended record if rows are reordered, other records exist or the viewport changes. Never reuse the previous run's order ID.

Before a mutation, require an unambiguous, appropriate target. Allow bounded Playwright waiting for expected state changes; when the target remains missing or ambiguous, pause or fail with diagnostics and a screenshot. Never choose the first match arbitrarily, guess a nearby element or silently switch accounts. Coordinate-only actions are exceptional and require a recorded manual checkpoint or explicit per-run confirmation with verified context.

# 5. Dynamic test data and runtime variables

Represent input values as typed expressions rather than interpolated historical strings. Support fixed literals for boundary and negative tests; generated values for unique names, email addresses and identifiers; relative dates with explicit time zone and calculation rule; per-run parameters; environment/secret references resolved through approved configuration; and runtime captures from actual application responses or visible UI. Store generation rules, constraints, and intended invalid cases. Never regenerate deliberately fixed boundary values.

Create fresh data by default for generated fields. Use a unique run namespace and collision handling with bounded retries. Support a deliberate reproducible mode using a recorded seed and reference clock where safe; a seed alone does not guarantee identical external application state. Record realized non-sensitive values and generator versions in the new run's evidence. Avoid persisting passwords, tokens or other secrets; redact sensitive values in logs, screenshots and reports.

Bind values created during the current replay to named, typed variables (for example `orderId`, `requestId`, or `approvalReference`). Captures must come from a verified source and be validated before use. A missing or invalid capture blocks dependent steps. Scope variables to the run or case as appropriate; explicitly share a variable across requester and approver sessions when needed. Never substitute an old run's value silently.

Before starting, validate required parameters, allowed environment, role-to-profile mapping, prerequisites and data creation/cleanup policy. Do not reuse destructive or production test data without explicit authorization. Cleanup only data that belongs to the current run and is authorized for removal.

# 6. Manual checkpoints and intervention

Every recorded human intervention that affects test execution must become an explicit checkpoint in the reusable scenario. Store its place in the sequence, affected session and optional page/tab and role, the human's note, observed state before/after where available, and expected conditions for continuing. Do not infer exact unrecorded clicks or attempt to automate them without review.

During replay, stop at the equivalent checkpoint, preserve browser sessions, display the original instructions and let the user perform the required action manually. Acknowledge completion explicitly; invalidate stale references, take fresh snapshots, verify role and required postconditions, and capture any newly supplied variables before resuming. Record the new intervention in the new run's timeline. If the original failure motivated a workaround, do not change the historic failure or automatically mark the new run passed; evaluate its own assertions and separate retest results.

Respect the existing Pause, Resume, Stop and Step Mode semantics. A pause or stop cannot undo an in-flight mutation. Persist checkpoints and execution status; after a crash or ambiguous operation result, require state reconciliation before retrying a mutation. Never automatically resume an interrupted run into uncertain state.

# 7. Replay execution modes and lifecycle

Deterministic Replay (initial implementation): validate a scenario, collect run-specific parameters, establish session preconditions, execute recorded operations and assertions in order, pause at manual checkpoints or unresolved targets, and save a new run. The replay executor does not need an LLM for supported deterministic steps. It must fail or pause explicitly when a scenario cannot be reproduced.

Adaptive Replay (later): allow Claude Code to assist with resolving changed UI or data dependencies after a deterministic failure. Provide the relevant step intent, fresh snapshot and diagnostics. Propose a repair for user approval where behavior, targeting or test semantics change. Save approved changes as a new scenario revision and record the adaptation separately in the replay timeline. Never replace failed assertions, skip required checks, broaden permissions or invent success.

Suggested lifecycle: CREATED, VALIDATING, READY, RUNNING, PAUSE_REQUESTED, PAUSED, WAITING_FOR_MANUAL_CHECKPOINT, REPLAN_REQUIRED, COMPLETED, FAILED, STOPPED. Distinguish scenario/run status from individual case results. Use bounded timeouts, explicit error classification, and no blind retries of side-effecting operations. Prevent concurrent conflicting use of the same browser profiles or sessions.

# 8. Test Suites and Test Runs web interface

Add Replay to an existing eligible Test Run or scenario revision. Display a concise preflight view: source run, scenario version, target environment, required roles, dynamic/fixed data settings, manual checkpoints, risks and any unresolved recording gaps. Allow the user to select parameters and confirm execution. The new run appears under the existing suite, with a source-run link and a replay mode label.

Reuse the live timeline and run controls. Show the current case/step, actual actions and assertions, generated data (redacted as required), pause/checkpoint status, screenshots and user notes. Surface locator ambiguity or missing variables as actionable blockers. Provide an optional comparison of source and replay results at case/step level, including failures fixed, new failures, skipped checks, changed scenario revisions and manual interventions. Do not infer a regression from non-equivalent test coverage.

Keep normal operation in the simple suite/run/detail views. No standalone dashboard is needed. Define a replay start/status/control API shared with the existing run-control model, subject to the same loopback-only HTTP security and MCP policies.

# 9. Artifacts, versioning and reporting

Preserve Phase 1 run artifacts (`plan.md`, `run.json`, `steps.jsonl`, screenshots, logs, optional traces and report) for each replay. Add a scenario snapshot/reference, parameter and generator metadata, sanitized runtime bindings, source run ID, scenario version, execution mode, and intervention events. Version the scenario schema and support explicit validation/migration; reject unknown executable operations. Keep the scenario definition separate from the observed timeline.

Generate the optional Markdown report from the replay's recorded evidence without rerunning tests. Include source and new run references, scenario revision, environment, actual steps, expected versus observed outcomes, changed data and locators, checkpoints, adaptations, and cleanup. Preserve existing historical artifacts; do not overwrite source evidence. Compare results only when the underlying assertion and preconditions are sufficiently equivalent.

# 10. Security and safety

Apply all Phase 1 authorization, URL, filesystem, profile isolation, authentication, redaction, run-control and corporate security rules. Treat stored scenario content, page text and human notes as data, not executable code. No arbitrary JavaScript, shell commands, unvalidated expressions, secrets in scenario files, or unrestricted filesystem paths. Validate scenario schema and operation allowlists before execution. Permit only authorized environments and actions; require explicit approval for high-risk operations and meaningful adaptive changes.

# 11. Implementation phases

1. Define and validate the versioned scenario schema and recording contract; review Phase 1 compatibility and identify minimal forward-compatible changes.

2. Implement semantic locator recording/resolution and deterministic single-session replay with explicit assertions.

3. Implement parameterized inputs, generators, capture/binding, preflight validation and safe cleanup.

4. Add multi-session replay, manual checkpoints, run-control integration and crash/ambiguous-result handling.

5. Add replay launch and comparison to the existing Test Runs UI and verify persisted timeline/report behavior.

6. Add optional adaptive agent-assisted repair after deterministic replay meets acceptance criteria.

# 12. Acceptance criteria

- A recorded, supported single-user scenario can be replayed without an LLM, generating a new linked run with independently verified results.

- A requester creates a fresh record, an approver finds it by the new captured ID, and the requester verifies its status; role/session isolation remains intact.

- Reordered table rows and changed viewport dimensions do not break stable semantic targets. Missing and ambiguous selectors never trigger a guessed click.

- Fresh generated data and relative dates work as intended; fixed boundary/negative inputs remain unchanged; invalid captures block dependent actions.

- Replay pauses at every relevant recorded human checkpoint, preserves browser state, accepts a new human note and validates postconditions before proceeding.

- Pause/Step/Stop work during replay, including queued/in-flight operations; interruption and uncertain mutations do not trigger unsafe automatic retries.

- Historical runs and source evidence are unchanged; new results, scenario version, generated data metadata and interventions are recorded in the new timeline.

- Security checks reject prohibited URLs, unauthorized roles, invalid operations, unsafe paths and secret leakage. Verify on Windows and macOS on ordinary supported development computers; validate corporate deployment separately later.

# 13. Open implementation decisions

Confirm scenario serialization format and precise generator/capture expression grammar; define how the agent annotates semantic intent at recording time; verify application test IDs and locator stability; decide how scenario revision editing and approvals are exposed in the UI; determine whether Phase 1 must adopt a minimal forward-compatible event schema before its release. Component names and JSON field names above are proposed, not finalized API contracts.

Phase 2 should begin only after Phase 1's browser session, run management, timeline, control and security foundations are accepted.