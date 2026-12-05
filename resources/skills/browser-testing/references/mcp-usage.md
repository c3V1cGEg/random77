# MCP usage

Discover the actual MCP tools and schemas. The names below match the server; they are not permission to invent arguments. Use structured results and explicitly distinguish tool transport failures from application failures.

- get_testing_skill: bundle or version; distribution only.

- test_run_start/list/attach/detach/status/read/event/wait_for_resume/finish/report: coordinate run discovery, explicit attachment by run ID, approvals, event recording, control and completion. Pass the run ID as `run` to every browser tool. test_run_event types: plan (Markdown revision plus case list; `cases[].rules` = knowledge rule IDs), case_start (retestOf for a retest), case_result, step, defect, observation, note, cleanup, acknowledge (delivered instruction IDs), reconcile (after UNCERTAIN results, an interruption or a manual intervention) and checkpoint (see Recording for replay). test_run_read returns scoped, paginated plan, cases, instructions, captured variables, events or run files. test_run_report writes report.md from the saved timeline; `followUps` (rules, test, reason) fills its last section, Recommended Follow-up Tests. For resumption, request only the needed saved plan/progress/evidence and verify actual state before continuing. Use returned identifiers and paths. If the API lacks an essential operation, report it; do not fabricate acknowledgment or state.

- knowledge_status/search/read (toolset `knowledge`): the approved knowledge base; read-only. Add `rules` (rule IDs) to browser_assert and to defect, observation and case_result events. See references/workflows/knowledge.md.

- Tool sets: the server lists the tools of an ordinary test run. Others are listed only after `tools_enable {toolsets}`: `replay` (scenario_* and replay_*), `diagnostics` (browser_console_logs, browser_network_errors), `input` (browser_hover, browser_scroll, browser_upload_file), `windows` (browser_switch, browser_focus), `skill` (get_testing_skill), `knowledge` (knowledge_status, knowledge_search, knowledge_read). Enable a set when the task needs it, not up front; an error saying a tool is disabled means its set is not enabled yet.
- browser_open/list/switch/focus/close: manage isolated named persistent profiles (browser_switch and browser_focus only where the server lists them). Logical switch is not OS focus. Close only an authorized session; keep other sessions intact.

- browser_navigate/snapshot: inspect the intended session and primary page; refresh snapshots after navigation, DOM changes, manual intervention, or stale references.

- browser_click/fill/press_key/select_option/hover/scroll: perform scoped actions with unambiguous current targets. Prefer test IDs, roles, labels or scoped text to coordinate clicks. When the same control repeats (a button per table row), scope it with `target.within`, e.g. `{role:'button', name:'Approve', within:{role:'row', hasText:'ORD-17'}}`, instead of `nth`. Verify consequences. Never use arbitrary script execution or alternate tools to bypass restrictions.

- browser_wait_for/assert: wait for a meaningful observable condition with bounded timeout, then verify expected behavior. Prefer conditions over fixed sleeps.

- browser_screenshot/console_logs/network_errors: collect relevant sanitized evidence. Capture only what is needed; do not expose credentials or unrelated data.

- browser_upload_file/handle_dialog: use approved fixtures and explicit expected dialog behavior; when a browser action returns DIALOG_PENDING, inspect the compact type/message and dialog ID, assert expected metadata where relevant, then explicitly accept or dismiss the exact dialog (provide prompt text only where appropriate). Do not accept destructive or unexpected dialogs blindly. Do not repeat the triggering action; wait for its final outcome or reconcile uncertain state, then assert the application's resulting behavior. After a reconnect, test_run_status shows a pending dialog. BLOCKED with reason DIALOG_PENDING names a dialog that no action of yours opened: handle it the same way. STALE_DIALOG means the dialog is gone, often closed by the human: take a snapshot instead of retrying. Answering a dialog is blocked while the run is paused or stopped. When paused, wait for the human's step or resume (test_run_wait_for_resume).

## Recording for replay

Every action and assertion is recorded with its target and arguments, so a finished run can become a replayable scenario. Annotate in the same calls; there is no separate recording mode.

- **Inputs:** a value typed with browser_fill or browser_select_option is fixed unless you say otherwise. Add `input` when it is not: `{kind:'param', name:'customer'}` for data the tester chooses per run, `{kind:'generated', rule:'text'|'email'|'id'|'number'|'date'}` for a value that must be unique each time (e.g. a new record's name), `{kind:'var', name}` for a value captured earlier in this run, `{kind:'secret', name}` for a secret from the environment (never typed by you in normal testing). Boundary and negative values stay fixed.
- **Captures:** when the application creates something that later steps refer to (an order ID, a generated name, a URL with an ID), read it with browser_capture (`name`, `source` text|value|url, `target`, optional `pattern` with one group and `type` string|integer|id). Use the variable in later fills with `input {kind:'var'}` and in `within.hasText` or assertions by its value.
- **Checkpoints:** whatever only the human can do (sign-in, MFA, a manual approval outside the browser) is recorded with `test_run_event` type `checkpoint`: `summary` = what the human must do, `expected` = the observable state that shows it is done, plus `sessionId`.
- **Sign-in:** sign in as the user's instructions say. When the user lets the agent sign in, type the credentials the user gives (pass `input: {kind: "secret", name: "password"}`); when the user signs in manually, record a checkpoint. Never write credentials into notes, events, cases or reports.
- **Targets:** refs are translated to role and name automatically; a target that cannot be made unique without a position is reported as a gap later. Prefer targets a replay can find again.

## Repairing a replay

Only when the human asks you to look at a replay that could not find a target:
1. Enable the tools with `tools_enable {toolsets:['replay']}`. `replay_failures {run}` gives each step whose target did not resolve: the step (its intent), the failure, diagnostics (same-role elements, candidates), evidence and a snapshot of the role's page.
2. Find the element the step meant. Propose it with `replay_propose_repair {run, step, target, rationale}`, using role and name, label, test ID, text or placeholder, scoped with `within` when needed. No refs and no `nth`. The rationale says why it is the same element (from the snapshot or diagnostics).
3. Never propose a repair to make a failed assertion pass, and do not change what a check expects: report those as findings. The human approves or rejects in the UI; the approved repair becomes a new scenario revision.

For each case, supply validated run/session/tab identifiers as applicable. Read control status when required and handle blocked responses without side effects. Avoid repeated mutations after timeout: inspect the current state and determine whether the action actually happened. Log evidence references rather than large base64 images or repeated page dumps when available. Do not claim that a foreground request guarantees OS focus.
