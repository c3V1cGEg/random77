# MCP usage

Discover the actual MCP tools and schemas. The names below match the server; they are not permission to invent arguments. Use structured results and explicitly distinguish tool transport failures from application failures.

- get_testing_skill: bundle or version; distribution only.

- test_run_start/list/attach/detach/status/read/event/wait_for_resume/finish/report: coordinate run discovery, explicit attachment by run ID, approvals, event recording, control and completion. Pass the run ID as `run` to every browser tool. test_run_event types: plan (Markdown revision plus case list), case_start (retestOf for a retest), case_result, step, defect, observation, note, cleanup, acknowledge (delivered instruction IDs) and reconcile (after UNCERTAIN results, an interruption or a manual intervention). test_run_read returns scoped, paginated plan, cases, instructions, events or run files. test_run_report writes report.md from the saved timeline. For resumption, request only the needed saved plan/progress/evidence and verify actual state before continuing. Use returned identifiers and paths. If the API lacks an essential operation, report it; do not fabricate acknowledgment or state.

- browser_open/list/switch/focus/close: manage isolated named persistent profiles (browser_switch and browser_focus only where the server lists them). Logical switch is not OS focus. Close only an authorized session; keep other sessions intact.

- browser_navigate/snapshot: inspect the intended session and primary page; refresh snapshots after navigation, DOM changes, manual intervention, or stale references.

- browser_click/fill/press_key/select_option/hover/scroll: perform scoped actions with unambiguous current targets. Prefer test IDs, roles, labels or scoped text to coordinate clicks. Verify consequences. Never use arbitrary script execution or alternate tools to bypass restrictions.

- browser_wait_for/assert: wait for a meaningful observable condition with bounded timeout, then verify expected behavior. Prefer conditions over fixed sleeps.

- browser_screenshot/console_logs/network_errors: collect relevant sanitized evidence. Capture only what is needed; do not expose credentials or unrelated data.

- browser_upload_file/handle_dialog: use approved fixtures and explicit expected dialog behavior; when a browser action returns DIALOG_PENDING, inspect the compact type/message and dialog ID, assert expected metadata where relevant, then explicitly accept or dismiss the exact dialog (provide prompt text only where appropriate). Do not accept destructive or unexpected dialogs blindly. Do not repeat the triggering action; wait for its final outcome or reconcile uncertain state, then assert the application's resulting behavior. After a reconnect, test_run_status shows a pending dialog. BLOCKED with reason DIALOG_PENDING names a dialog that no action of yours opened: handle it the same way. STALE_DIALOG means the dialog is gone, often closed by the human: take a snapshot instead of retrying. Answering a dialog is blocked while the run is paused or stopped. When paused, wait for the human's step or resume (test_run_wait_for_resume).

For each case, supply validated run/session/tab identifiers as applicable. Read control status when required and handle blocked responses without side effects. Avoid repeated mutations after timeout: inspect the current state and determine whether the action actually happened. Log evidence references rather than large base64 images or repeated page dumps when available. Do not claim that a foreground request guarantees OS focus.
