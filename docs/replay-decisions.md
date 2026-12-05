# Replay engine decisions

These decisions settle the open points of plan 002 (§13) and the review notes in its task list. Later replay tasks refer to them as RD1–RD10. Phase 1 decisions are in `docs/decisions.md`.

## RD1 — Scenario format

A scenario revision is one JSON file, validated by a zod schema in `src/shared/scenario.ts` (`schemaVersion: 1`). The same schema validates scenarios read from disk, received over MCP or HTTP, and produced by the recorder. Unknown keys and unknown operations are refused. A newer `schemaVersion` is refused. An older one goes through a migration function per version; none exist yet.

## RD2 — Values and captures are structured JSON, not a string language

A step's input is a `Value` object. There is no template syntax and nothing is evaluated.

| Value | Meaning |
|---|---|
| `{ "literal": "100" }` | Fixed. Boundary and negative inputs are always literals and are never regenerated. |
| `{ "param": "customer" }` | A run parameter, entered at replay start. |
| `{ "var": "orderId" }` | A variable captured earlier in the same replay. |
| `{ "generate": { "kind": "text" \| "email" \| "id" \| "number" \| "date", … } }` | A generated value. Its options (prefix, length, range, date offset and time zone) are fixed by the schema. |
| `{ "secret": "APP_API_KEY" }` | A secret reference (RD7). |
| `{ "concat": [Value, …] }` | Parts joined, for example a prefix and a generated ID. |

A capture reads one value from the page into a named variable: the source is an element's text, an input's value, or the page URL. An optional regular expression with one group extracts the part to keep, and a type (`string`, `integer`, `id`) validates it. A capture that finds nothing or does not match fails, and the steps that use the variable are blocked. The replay validates the type again before it stores the value.

Variables are declared with a type, a scope and whether they are shared: `{ "name": "orderId", "type": "id", "scope": "run", "shared": true }`.
- `scope` is `run` (the default: later cases and cleanup can use it) or `case` (forgotten when its case ends).
- A variable is used only by the role whose session captured it, unless `shared` is `true`. An example is the ID that the requester captures and the approver searches for.

The validator refuses a use outside these rules (`VAR_BEFORE_CAPTURE`, `VAR_SCOPE`), and the replay checks them again. Every replay starts with no variables, so a value from an earlier run is never used. If a variable's capture failed, each step that uses it is blocked, and the note names that capture. Steps that don't use the variable still run.

## RD3 — How the agent records intent

The agent annotates while it tests, in the same calls it already makes. There is no separate recording mode.

- **Targets:** every element tool resolves the target once it is found. A snapshot ref is stored together with the element's role and accessible name, or else its label, test ID or placeholder, as the `semantic` target. Steps are built from `semantic`, never from refs.
- **Inputs:** `browser_fill` and `browser_select_option` take an optional `input` argument saying what the value is: `{ "kind": "fixed" }` (the default), `{ "kind": "param", "name": … }`, `{ "kind": "var", "name": … }`, `{ "kind": "generated", "rule": … }`, or `{ "kind": "secret", "name": … }`. Without it, the value is a literal. Values of password fields and values the redactor changes are never stored.
- **Captures:** a new tool `browser_capture` reads and validates a value, stores it as a run variable, and records a `capture` event.
- **Checkpoints:** `test_run_event` gets the type `checkpoint`: a description of what the human must do, the session, and the state expected afterwards. Human interventions and manual sign-ins recorded in Phase 1 also become checkpoints.

## RD4 — Storage

Scenarios live under the artifact root, next to the runs: `<artifactRoot>/scenarios/<suiteId>/<scenarioId>/r<revision>.json`, plus `scenario.json` with the scenario's title, suite, source run and revision states. A revision file is written once and never changed. A replay run records the scenario ID and revision it used, and copies the revision into its own run folder as `scenario.json`.

## RD5 — Revision approval

A revision is `draft` or `approved`. The agent and the recorder can create drafts; only a human approves, in the UI or over the HTTP API with the CSRF header. A draft with open gaps (RD9) cannot be approved. Only approved revisions can be replayed. Changes are a new revision; approval never changes a revision's content.

## RD6 — States: no second state machine

Plan 002 §7 lists its own states. They map onto the Phase 1 run model, with one addition:

| §7 state | Phase 1 model |
|---|---|
| CREATED, VALIDATING, READY | Preflight, before the run exists. The run is created only when preflight passes and the human confirms. |
| RUNNING, PAUSE_REQUESTED, PAUSED, STOPPED, REPLAN_REQUIRED | `control`, unchanged. |
| WAITING_FOR_MANUAL_CHECKPOINT | `replay.checkpoint` on the run record: the checkpoint waiting for the human, with its deadline. The gate stays as it is; Stop ends the wait. |
| COMPLETED, FAILED | `lifecycle: completed`; the case results say whether anything failed. An engine error that ends the replay sets the outcome and marks the remaining cases `NOT_RUN`. |

**Preflight.** One read-only check produces the result that MCP (`scenario_preflight`), the HTTP API (`POST /api/scenarios/:id/preflight`) and the UI all use. `ReplayEngine.start` runs the same check and refuses to start if any check fails.

| Check | Fails when | Warns when |
|---|---|---|
| `scenario`, `approval`, `gaps` | the scenario or revision does not exist, the revision is not approved, or it has open gaps (recorded, or found by the current validator) | |
| `params` | a required parameter has no value, or an unknown parameter is given | |
| `environment` | an origin is outside `policy.allowedDomains` | |
| `production` | steps change data on a production origin and `policy.allowProductionMutations` is off | a production origin is used at all |
| `roles` | a profile is not configured, is mapped to two roles, or is held by another session, or the new sessions would exceed `browser.maxSessions` | |
| `secrets` | a secret is not in `replay.secretEnv`, is not set, or is shorter than 4 characters | |
| `data` | the seed or the reference clock is invalid | |
| `cleanup` | | the scenario changes data and has no cleanup |
| `suite`, `busy` | the suite is gone, or another run is executing | |

The result also lists the source run, origins, the role-to-profile mapping, parameter values, generated values and secret names (never their values), checkpoints, the cleanup policy and the number of steps that change data.

**Cleanup and collisions.** A variable marked `owned` identifies data the scenario creates (e.g. the new order's ID). A cleanup step that clicks, fills, selects or presses must target owned data: either its target has `within.hasText` of an owned variable, or the role's last cleanup navigation went to a URL containing one. Otherwise the validator records a `CLEANUP_NOT_OWNED` gap, which blocks approval. At replay, cleanup runs after the cases, and each step is recorded as a `cleanup` event (`done`, `skipped`, `failed` or `uncertain`) with the owned values it touched. A step whose owned variable was not captured in this run is skipped, so data from earlier runs or other people is never removed. Cleanup does not run after an early end. A failed step ends a `required` cleanup and is skipped under `best_effort`. An operation with an unknown outcome ends any cleanup and is never retried. Fresh generated values never repeat a value that an earlier replay of the same scenario recorded. A collision is regenerated up to 20 times before the step is blocked (`NOT_UNIQUE`). A deliberate reproduction with a seed reuses the recorded values.

**Checkpoints.** A `checkpoint` step has an `instruction` and an `expectedState`. It can also have `postconditions` (checks like `assert`) and `provides` (declared variables the human supplies). The replay records the original instruction as a `checkpoint` event (`waiting`), sets `replay.checkpoint`, and waits with the browsers open. The wait happens outside the browser queue and is bounded by `timeouts.humanWaitMs`. A confirmation needs a note. It is refused immediately, and the replay keeps waiting, when the note is missing or the supplied values are missing, undeclared, of the wrong type or look like credentials. A confirmation is recorded as an `intervention` by the human, with the note and the supplied values. Before the next step:

**Run control.** A replay uses the gate of an ordinary run, through the same HTTP control:

- **Pause:** an operation already in flight completes. The next step is refused by the gate, recorded as `BLOCKED:PAUSED`, never reaches the page, and is retried after Resume.
- **Step:** lets exactly one operation through, then the run is paused again.
- **Stop:** an operation in flight settles. The next step is recorded as `BLOCKED:STOPPED`, the remaining cases become NOT_RUN, and cleanup does not run.

Waiting for the human (pause, checkpoint, reconciliation) happens outside the browser queue, so the browser, HTTP and the UI stay available.

**Interruption and recovery.** The run record keeps the position of the next step, the captured variables (values read from the page and validated, never secrets) and the test data (seed, clock, generated values). After a crash or restart, a replay that was executing is interrupted:

- **Where it stopped:** the position is recorded.
- **Uncertain step:** a step that changes data with no settled result becomes an uncertain operation.
- **Checkpoint:** a pending checkpoint wait ends.
- **Reconciliation:** required, because live browser state did not survive.

A graceful shutdown leaves the run the same way. A human inspects the state and records a reconciliation. Only then can the replay be resumed. Resuming:

- keeps the finished cases, which are not run again;
- marks the interrupted case BLOCKED and never retries its steps;
- continues with the next case, using the same variables, seed and clock. Values generated before the interruption are kept and not generated again.

A cleanup that was interrupted is not repeated. Nothing resumes automatically.

**HTTP API.** The replay routes sit behind the same loopback Host and Origin checks, UI session cookie and CSRF token as the rest of `/api`. The MCP bearer token is not accepted there.

| Route | Purpose |
| --- | --- |
| `GET /api/scenarios?suiteId=` | List scenarios. |
| `GET /api/scenarios/:id` | Scenario details. |
| `GET /api/scenarios/:id/revisions/:rev` | One revision. |
| `POST /api/scenarios/:id/revisions` | Add a revision. |
| `POST /api/scenarios/:id/revisions/:rev/approve` | Approve a revision. |
| `POST /api/scenarios/:id/preflight` | Run the preflight. Body: `{revision?, params?, data?}`. |
| `POST /api/scenarios/:id/replays` | Start a replay. Same body as the preflight. Returns 202 with the run, or the error `code` and the failed preflight. |
| `GET /api/runs/:id/replay` | Replay status: revision, parameters, position, pending checkpoint, generated data, captured variable names, counts, uncertain operations, outcome. |
| `POST /api/runs/:id/control` | Pause, Resume, Step or Stop. This is the existing run control. |
| `POST /api/runs/:id/checkpoint` | Confirm the pending checkpoint. Body: `{note, variables?, stepId?, author?}`. |
| `POST /api/runs/:id/reconcile` | Record the reconciliation after an interruption. |
| `POST /api/runs/:id/replay/resume` | Resume an interrupted replay. |

Errors carry a stable `code`: `NOT_APPROVED`, `MISSING_PARAMS`, `REPLAY_BUSY`, `RECONCILE_REQUIRED`, `NOT_RESUMABLE`, `NO_CHECKPOINT`, `INVALID_ARGS`, and others.

- the role's session must still be open with its profile;
- a fresh snapshot replaces the refs taken before;
- every postcondition must hold, or the case is BLOCKED;
- the supplied values become variables of the checkpoint's role.

A timeout ends the replay, and Stop ends the wait.

The run record gets an optional `replay` object: source run, scenario ID and revision, parameters (non-secret), the position of the next step, and the pending checkpoint. The plan of a replay run is generated from the scenario and approved by the scenario's approval, so `PLAN_NOT_APPROVED` does not apply.

## RD7 — Secrets

Phase 1 has no secret store, and replay does not add one. The configuration lists the names of environment variables a replay may read: `replay.secretEnv: ["APP_API_KEY"]`. `{ "secret": "APP_API_KEY" }` is resolved from the server's environment at the moment of the step. The value is added to the redaction set of the run, so it does not reach events, logs, reports or screenshots' metadata. A scenario that contains a literal that the redactor would change is refused. Sign-in stays manual: a login page is a checkpoint, not a step with a password.

## RD8 — No CSS targets in schema version 1

§4 allows stable CSS as a last resort. Phase 1 has no CSS targets on purpose, and test IDs cover the stable-attribute case. Version 1 has none either. A step whose element had no role and name, label, test ID or placeholder becomes a gap (RD9). This can be reconsidered with evidence from real applications.

## RD9 — Gaps

The recorder lists everything it could not turn into a reliable step: a ref without a semantic target, a positional target (`nth`), an unknown or failed tool call, a variable used before any capture, an intervention without a description of the expected state. Each gap names the source event. A revision with gaps can be saved as a draft but not approved. The human resolves a gap by editing it in a new revision or by turning the step into a checkpoint.

## RD10 — The replay executor holds the run

A replay holds its run like an agent, under the internal client ID `replay:<runId>`, and records its events with the new actor `replay`. Phase 1 executes at most one run at a time, so an agent run and a replay never execute together. Replay steps go through the same `execute()` path as MCP tool calls: the gate, the scheduler, dialogs, `UNCERTAIN` and event recording are the same. Positional targets (`nth`) are refused in scenarios unless a human marked the step as confirmed; `within` (container scope) replaces most of them.

## UI

- **Suite page:** lists the suite's scenarios. In the run list, a replay run has a `replay` label, a link to the scenario revision it ran, and a link to its source run.
- **Finished run:** "Replay…" opens the scenario recorded from that run. If none exists yet, it drafts one first.
- **Scenario page:**
  - shows the revisions, their gaps and approval;
  - shows the preflight: source run, revision, environment (including production origins), roles and profile availability, test data (kinds of generated values, secret names, seed and clock), checkpoints, risks (the number of steps that change data, and the cleanup policy) and gaps;
  - each failed or warning check is shown together with what the human can do about it;
  - parameters and the seed and clock are entered there, and "Check again" re-runs the preflight;
  - "Start replay" stays disabled until the preflight passes and the human ticks the confirmation;
  - if the server refuses the start, the page shows the preflight the server returned.
- **Replay run page:**
  - links the scenario revision and the source run;
  - while the replay waits at a checkpoint, it shows the instruction, the expected state and the role, with fields for the note and the values the checkpoint provides;
  - generated values are shown redacted (their first two characters only), and captured variables by name only;
  - an interrupted replay first asks for a reconciliation, then offers "Resume replay".

## Run comparison

`GET /api/runs/:id/compare[?with=<run>]` compares a finished replay with the run its scenario was recorded from, or with an earlier replay of the same scenario. The run page shows it under "Compare with an earlier run". Comparing only reads the stored runs, events and scenario revisions; it changes nothing.

- **Baseline.** Against the recorded run, the source side is what the recorder reads from that run's events, with failed assertions kept: they are checks the tester made, even though drafts leave them out. Against an earlier replay, the source side is the revision that replay ran, with its recorded step outcomes.
- **Equivalence.** A case is equivalent when both sides run the same steps in the same order, ignoring IDs, notes, confirmation flags, source references and timeouts. A missing role means the scenario's only role, and a recorded navigation whose query string the recorder dropped is compared by origin and path. Against an earlier replay, every parameter the case reads must also have the same value.
- **Claims.** `fixed` and `new_failure`, per case and per assertion step, are claimed only for equivalent cases with PASS or FAIL on both sides. Any other result is `inconclusive`. A case with changed checks or preconditions is `not_comparable` and lists the reasons; its results are shown, but no regression or fix is claimed. Cases on one side only are listed as such.
- **Skipped checks.** These are checks of the source run that the replayed revision removed, or that the replay did not reach in an equivalent case.
- **Interventions.** Manual interventions are listed per case, for both runs.

## Replay report

`test_run_report` on a replay run adds a "Replay" section to `report.md` (and a `replay` object to `report.json`). It is built from the replay run's record, its events and the scenario revision it ran. That revision is read through the repository, so its hash is checked. Nothing is re-executed. Generating the report writes only into the replay run's own folder: the source run's files are never read for it or changed.

- **Header.** Lists:
  - the scenario, its revision and hash prefix, and the source run;
  - the environment origins and notes, and role → profile;
  - the non-secret parameters;
  - the names of captured variables (never their values).
- **Steps as executed.** Every scenario step, including cleanup steps, in order, with:
  - its role, the operation and the locator it is written with (and what it resolved to, when recorded);
  - the status it ended with (or "not run");
  - expected versus observed, and evidence with event numbers.
  Observed text is shown as recorded in the event.
- **Generated test data.** Shows the generator version, seed, clock and namespace, which reproduce the values. The values themselves are redacted, as in the UI.
- **Checkpoints.** For each one: the instruction and expected state, its final status (waiting, passed, failed, interrupted or not reached) and the human's note. Checkpoint and intervention events now carry the case ID.
- **Cleanup.** The policy and the cleanup events.
- **Unreadable revision.** If the scenario revision cannot be read (missing, or changed on disk), the report says so as a limitation, and lists checkpoints from the events only.

## Adaptive replay (repairs)

§7 lets Claude Code propose a repair after a deterministic failure; a human approves it in the UI.

- **What can be repaired.** Only the `target` of a step whose target did not resolve (`TARGET_MISSING`, `TARGET_AMBIGUOUS`, `TARGET_NOT_VISIBLE`, `CONTAINER_MISSING`, `CONTAINER_AMBIGUOUS`, `REF_TARGET`) in a replay that has finished. A failed assertion is a result, not a locator problem, and is never repaired. Values, URLs, roles, checks and expected values cannot change, so a repair cannot skip a check or reach anything the revision could not.
- **Which targets.** Semantic ones only. A ref cannot be replayed, and `nth` is refused: a position is what the human must confirm in a reviewed revision. The repaired document must validate with no issue the replayed revision did not already have.
- **A check whose target changes.** Assert, wait and capture steps read their target, so a new target changes what is checked. These repairs are allowed but flagged (`changesCheck`), and the UI warns.
- **Where it is recorded.** Proposals and decisions are events of the replay run, not a second store: the repair ID is the sequence number of its proposal. The replay's own step events are never changed. One proposal per step may be pending.
- **The probe.** The tool resolves the proposed target on the role's open page with the replay's resolver (read only, through the scheduler as an observation). It informs the human; it does not decide.
- **Approval.** The human's approval applies the target to the latest revision, saves it as a new revision and approves it in one step, since the change was reviewed. The approval is refused when the latest revision is a draft, or when the step differs from the replayed revision. A repair never overwrites someone else's edit, and unrelated edits in later revisions are kept.
- **No approval over MCP.** As for revisions, only a human approves, over the UI API with the CSRF token.
