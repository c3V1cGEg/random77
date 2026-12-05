# Replay

A finished test run can be turned into a **scenario**: a versioned JSON document with every action and check the agent made, its targets, values, captures and the manual steps. After a person approves a scenario revision, it can be **replayed** without an LLM. The replay executes the steps through the same browser tools an agent uses, in a new run that links to its source. Decisions behind the design are in `docs/replay-decisions.md`, and the security rules are in `docs/security.md` (Replay).

## 1. Recording a run that can be replayed

There is no separate recording mode. Every action and assertion of a run already carries its intent: the tool, the semantic target and the arguments. The agent's skill (`references/mcp-usage.md`, "Recording for replay") tells it how to make a run replayable:

- **Targets:** use labels, roles with names, test IDs, text or placeholders. Snapshot refs are translated to role and name when the event is recorded. A target that needs a position (`nth`) becomes a gap that a human must confirm.
- **Inputs:** a typed value is fixed unless the agent marks it:
  - `input {kind:'param', name}` for data chosen per replay;
  - `{kind:'generated', rule}` for values that must be new each time, for example a new record's name;
  - `{kind:'var', name}` for a value captured earlier;
  - `{kind:'secret', name}` for a secret read from the environment.
  Boundary and negative values stay fixed.
  When a later step checks a generated value, the recorder adds a step that reads it back from its field (`capture` with `source: "value"`). The check then compares with the value the replay generated, not the one from the recording.
- **Captures:** when the application creates something that later steps refer to (an order ID), the agent reads it with `browser_capture`. Later steps then use the variable, for example in `within.hasText` to find the order's row, or in an assertion.
- **Checkpoints:** what only a person can do (signing in, MFA, an approval outside the browser) is recorded with `test_run_event` type `checkpoint`: what to do, the state that shows it is done, and the session.
- **Credentials are never typed or recorded.** Password fields are stored as `[REDACTED]` and become gaps.

Tips for the people who write the test task:
- Ask for one case per independent flow.
- Ask for the IDs of created records to be captured.
- Name the data the run may change.

## 2. Creating and reviewing a scenario

- **Create:** in the UI, open a finished run and choose **Replay…**. It drafts a scenario from the run when there is none yet, and opens the scenario page. Over the API, use `POST /api/runs/:id/scenario`. Through MCP, use `scenario_record` (the agent first lists the replay tools with `tools_enable`). The recorder builds revision 1 from the events:
  - failed actions are left out;
  - query strings are removed from navigations (gap `QUERY_DROPPED`);
  - anything it could not turn into a reliable step is listed as a **gap** with its step and source event.
- **Review:** the scenario page lists cases, steps and gaps. Edit the document to:
  - fix a target;
  - mark a value as a parameter;
  - add a checkpoint, postconditions or cleanup steps.
  Save it as a new revision with a note (`POST /api/scenarios/:id/revisions`). Gaps on changed steps go away. A gap can also be marked resolved without a change, which is recorded.
- **Approve:** only a revision without open gaps can be approved (`POST /api/scenarios/:id/revisions/:rev/approve`), and only approved revisions are replayed.
- **Immutability:** a revision file is never changed once written. Its hash is checked on every read, so a revision edited on disk is refused.

### Scenario format (schema version 1)

```json
{
  "schemaVersion": 1, "id": "sc_…", "suiteId": "s_…", "revision": 2, "title": "Order approval",
  "sourceRun": "r_…",
  "environment": { "origins": ["http://127.0.0.1:47950"], "notes": "local demo" },
  "roles": [{ "id": "requester", "profileId": "requester" }, { "id": "approver", "profileId": "approver" }],
  "params": [{ "name": "quantity", "default": "2" }],
  "variables": [{ "name": "orderId", "type": "id", "shared": true, "owned": true }],
  "cases": [{ "id": "TC-01", "title": "Requester's order is approved", "steps": [
    { "id": "s1", "op": "navigate", "role": "requester", "url": { "literal": "http://127.0.0.1:47950/orders/new" } },
    { "id": "s2", "op": "fill", "target": { "label": "Item" }, "value": { "generate": { "kind": "text", "prefix": "QA-" } } },
    { "id": "s3", "op": "fill", "target": { "label": "Quantity" }, "value": { "param": "quantity" } },
    { "id": "s4", "op": "click", "target": { "role": "button", "name": "Create order" } },
    { "id": "s5", "op": "capture", "name": "orderId", "source": "text", "target": { "role": "status" }, "pattern": "(ORD-\\d+)", "type": "id" },
    { "id": "s6", "op": "click", "role": "approver", "target": { "role": "button", "name": "Approve", "within": { "role": "row", "hasText": { "var": "orderId" } } } },
    { "id": "s7", "op": "assert", "role": "requester", "check": "visible", "target": { "role": "cell", "name": "Approved", "exact": true, "within": { "role": "row", "hasText": { "var": "orderId" } } } }
  ] }],
  "cleanup": { "policy": "none", "steps": [] }
}
```

- **Operations:** `navigate`, `click`, `fill`, `select`, `press`, `wait`, `assert`, `capture`, `switch_session`, `screenshot`, `checkpoint` (instruction, expected state, postconditions, values the human provides) and `dialog` (answers the dialog the previous step opened).
- **Values:** `literal`, `param`, `var`, `generate` (text, email, id, number, date with an offset in days), `secret` (an environment variable listed in `replay.secretEnv`) and `concat`. Nothing in a string is interpolated.
- **Checks:** the same as `browser_assert`: visible, hidden, enabled, disabled, checked, unchecked, text, exactText, value, count, url, title.
- **Roles:** each role is a browser session with its own profile. A step runs in its `role`, by default the first one. A variable used by another role than the one that captured it must be `shared`.
- **Cleanup:** cleanup steps run after the cases, even after a failure. The policy is `none`, `best_effort` or `required`. Steps that change data must target data the scenario created (`owned` variables).

## 3. Running a replay

1. **Preflight:** on the scenario page, choose a revision and enter parameters (and optionally a seed and clock to reproduce generated data). The preflight shows:
   - the source run, the revision and whether it is approved;
   - the environment and production rules;
   - roles and profiles;
   - generated data and secrets;
   - checkpoints, mutating steps and cleanup;
   - open gaps.
   A replay can start only when no check fails (`POST /api/scenarios/:id/preflight`).
2. **Start:** confirm explicitly (`POST /api/scenarios/:id/replays`). The replay creates a new run in the same suite (mode `replay`, linked to the source run) and opens a browser session per role. Sign in manually if a session asks for it.
3. **Run control:** Pause, Step and Stop work as for an agent's run. The current step finishes, and an uncertain mutation is never retried.
4. **Checkpoints:** the replay waits with the browsers open. Do what the instruction says, then confirm with a note (and the values the checkpoint provides). The postconditions are checked before the replay continues.
5. **Failures:** a target that cannot be found, or matches more than one element, stops that case as BLOCKED. Nothing is guessed. A failed assertion makes the case FAIL. Either way the next case runs, then cleanup.
6. **After a restart:** an interrupted replay records where it stopped. It resumes only after a person reconciled the browser state, and the interrupted case is not repeated.
7. **Results:**
   - The run page compares the replay with its source run or an earlier replay. Fixed and new failures are claimed only for equivalent cases.
   - **Write report** (or `POST /api/runs/:id/report`) produces `report.md` and `report.json` from the saved events: the steps as executed, expected versus observed, generated data, checkpoints and cleanup.

## 4. Repairing a replay with Claude Code

When a replay blocks a case because a target is gone or now matches several elements, Claude Code can propose a new target. A human decides.

1. **Ask Claude Code** to look at the failed replay. `replay_failures {run}` returns, for each step whose target did not resolve:
   - the step as replayed (its intent), the case, the failure code and message;
   - the diagnostics: the URL and title, the match count, and elements with the same role or the candidates;
   - the evidence (screenshot);
   - a bounded snapshot of the role's page, without refs, when its browser session is still open.
   Failed assertions are listed as not repairable.
2. **Claude Code proposes** with `replay_propose_repair {run, step, target, rationale}`. The target must be semantic (role and name, label, test ID, text or placeholder, optionally `within`). A ref, `nth`, the same target or one that makes the scenario invalid is refused. The proposal is checked against the open page (read only), and the result is shown as the probe. Nothing changes yet.
3. **Approve or reject** on the replay's run page, under **Proposed repairs**. The panel shows the target before and after, the rationale, the probe, and a warning when the step's target is what a check reads (assert, wait, capture). A rejection needs a note.
4. **An approved repair** is applied to the scenario's latest revision and saved as a new, approved revision. Its note names the step, the replay and the rationale, and the replayed revision stays as it was. Replay the new revision to check it.

Proposals and decisions are events of the replay run (`repair.proposed`, `repair.approved`, `repair.rejected`), apart from its steps. Over HTTP: `GET /api/runs/:id/repairs`, `POST /api/runs/:id/repairs/:rid/approve` (optional note) and `POST /api/runs/:id/repairs/:rid/reject` (note required).

## 5. Limits

- **Targets:** no CSS or XPath selectors in schema version 1. A target the page no longer offers by role, label, test ID, text or placeholder blocks its case and needs a new revision.
- **Recording gaps:** some recordings need a human edit before approval:
  - failed actions are left out;
  - query strings are dropped;
  - password fields are redacted;
  - positional targets must be confirmed.
- **Data:** generated values are unique within a replay and reproducible from seed and clock. Uniqueness against data already in the application is not checked. Cleanup only removes data through the application's UI, as the scenario describes it.
- **Sign-in:** the replay types a credential only from a `secret` value (an environment variable in `replay.secretEnv`); the scenario never stores it. Otherwise a profile that is not signed in needs a checkpoint, or a person who signs in when asked.
- **One replay at a time:** like agent runs, at most one replay executes. It holds the run, and an agent cannot attach to it while it executes.
- **Adaptive repair:** nothing is repaired automatically. Only a step's target can be repaired, and only after the step's target failed to resolve. A failed assertion, a changed value, URL, role or check, or a skipped step is never a repair: those need a reviewed revision. A repair is refused when a newer revision is still a draft or changed that step. The probe needs the role's browser session to be open, and a `within.hasText` built from generated or concatenated values cannot be probed outside a replay.
- **Platforms:** replay has been verified on Linux. Windows and macOS are still to be verified (task T27).
