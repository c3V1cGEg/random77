# Decisions — 001 Browser Testing MCP Server

Resolves the open points from the task list review (T01). Later tasks reference these IDs.

## D1 — Result status set (review R1)
Case results use exactly: `PASS`, `FAIL`, `BLOCKED`, `SKIPPED`, `NOT_RUN`.
The plan's §9 "NOT TESTED" maps to `NOT_RUN`. Reports count all five separately; `BLOCKED`/`SKIPPED` never count as passed.

## D2 — No authentication (review R2, revised)
- The server is a local tool: the user starts it on their own machine and uses it there. Like a local stdio MCP server or a local dev server, it has no login, token or session secret. Claude Code connects with the URL only, and the UI and the test results open without credentials.
- An earlier version required an MCP bearer token and a UI session secret. They were removed: they protected against other programs of the same user, which can read that user's files anyway, and they made setup harder.
- What stays, because it needs no setup: the server listens on loopback only; every request needs a loopback `Host` with the server's port and, if it has an `Origin`, the same loopback origin (403 otherwise). This stops web pages from reaching it through DNS rebinding or cross-site requests. `/api` mutations must be JSON (415 otherwise), which a form on another site cannot send.

## D3 — Runtime versions
- Node.js `>=24` (active LTS line); `.nvmrc` pins `26` (current LTS, used for development). npm `>=11`.
- Exact dependency versions are locked by `package-lock.json`; installs use `npm ci`.

## D4 — Configuration
- One JSON file, default `./browser-testing.config.json`, overridable with `--config <path>` or env `BROWSER_TESTING_CONFIG`. Runtime-validated with zod; unknown keys rejected.
- Defaults: bind `127.0.0.1`, port `47821` (`0` = any free port), data dir `./.browser-testing`, artifact root `./test-runs`, profiles root `./.browser-testing/profiles`.
- Secrets are never stored in the config file.

## D5 — Run-coordination tool names (§6, review R4)
The provisional names become final: `test_run_start`, `test_run_list`, `test_run_attach`, `test_run_detach`, `test_run_status`, `test_run_event`, `test_run_read`, `test_run_wait_for_resume`, `test_run_finish`. (`test_run_detach` and `test_run_read` added for explicit detach and scoped/paginated reads.) The skill text is reconciled in T38.

## D6 — Browser binary
- Production default: `channel: "chrome"` (locally installed Google Chrome), headed. No automatic browser downloads.
- Development/CI override: config `browser.executablePath` may point to an already-installed Chromium (e.g. the Playwright cache present in the development container). Used only where Chrome is unavailable; it is still Chromium-only, not multi-engine.
- Automated tests run headed under Xvfb on Linux (`xvfb-run`), or headless when `BT_TEST_HEADLESS=1`.

## D7 — Libraries
- Validation: `zod` (shared with the MCP SDK).
- HTTP: `express` (already a dependency of the MCP SDK's Streamable HTTP server support).
- JSON Schema for API testing: `ajv` with `ajv-formats` (both already dependencies of the MCP SDK). Request and response bodies are checked against the spec's schemas with JSON Schema 2020-12; OpenAPI 3.0 `nullable` and boolean exclusive bounds are converted first. There is no OpenAPI parser library: the `yaml` library and an own `$ref` resolver load the specs.
- Tests: `vitest` (unit, integration, UI with `jsdom` + Testing Library).
- UI bundler: Vite (build-time only).

## D8 — Tab/page identity (review R3)
`pageId` is optional everywhere; it defaults to the session's primary page (`p1`). General tab management stays deferred.

## D9 — Skill source and versioning
- The canonical skill tree lives in `resources/skills/browser-testing/`, extracted verbatim from §14 of the plan (LF line endings, one trailing newline per file); only tool names and tool-specific hints were reconciled with the implemented schemas.
- The skill version is the `metadata.version` field in `SKILL.md`, semantic versioning: patch for wording fixes, minor for new guidance or tools, major for changed workflows or incompatible tool usage. Every change to a file in the tree that is shipped to users bumps the version; the first release is `1.0.0`.
- Tools that the skill names but that belong to later milestones are tracked in `tests/integration/skill-source.test.ts` and removed from that list when implemented. The list is empty now that `browser_switch` and `browser_focus` exist.

## Session-scoped element refs

Playwright numbers snapshot refs per page (`e12`, `f1e3`), so two sessions on similar pages produce the same ref text, and a ref copied from one session would hit an unrelated element in the other. The server therefore prefixes every ref it returns with a scope tag that is unique per session/page for the server's lifetime (`s2e12`) and strips it before calling Playwright. A tagged ref used on another session or page fails with `CROSS_SESSION_REF`, and the error names the session it came from. Untagged refs are rejected by the input schema.

`browser_switch` only moves the logical target (the `active` marker in `browser_list` and a timeline event with the session's role). It does not raise a window, and every browser tool still requires an explicit `sessionId`, so a switch can never redirect a state-changing call.

## Dialogs in edge cases

- **Unexpected dialogs** (opened by a timer, not by an operation) are recorded on the timeline of the runs using the session. Page operations on that session return `BLOCKED` with reason `DIALOG_PENDING` and the dialog's ID until the dialog is handled.
- **Closed by the human in Chrome.** Playwright does not report this, so the server listens for Chrome's `Page.javascriptDialogClosed` on a DevTools session of its own for each page. The record is dropped, the session is unblocked, the suspended triggering operation settles by itself, and a `dialog.resolved` event with actor `human` records whether the dialog was accepted. The old dialog ID then returns `STALE_DIALOG`.
- **Pause, step and stop.** Answering a dialog stays subject to run control, as the plan requires: while the run is paused (or a pause is pending), `browser_handle_dialog` is blocked like any other operation. The suspended trigger keeps the pause at `PAUSE_REQUESTED`, and that would never settle by itself. Step and Resume are therefore allowed when the only operation in flight is the one suspended on a dialog. A step grants one permit, which the answer uses; when the trigger has finished, the run is `PAUSED` again. After a stop the agent cannot answer the dialog. The human answers it in Chrome (detected as above), or the session is closed, which ends the trigger.
- **Reconnect.** `test_run_status` includes the pending dialog, so a new agent session can handle it without repeating the triggering action.
- The triggering action is never replayed in any of these cases.

## Browser recovery

- **Chrome exits or its window is closed** (crash, kill, the human closing the last window): Playwright reports the context as closed. The session is marked closed, its refs and dialogs are dropped, and a `session.closed` event is recorded on the runs using it. Later calls fail at once with `SESSION_CLOSED`, and the other sessions are not affected. `browser_open` reopens the session; Chrome's stale profile lock is taken over. Cookies that Chrome had not yet written to disk before a crash can be lost: that is Chrome's behaviour.
- **An operation in flight when Chrome dies** ends with an error at once, and the queue continues.
- **A page that stops responding** (a script that never returns): Playwright's own timeout ends the action. If its call log shows that the input had already been sent, the result is `UNCERTAIN`, not `TIMEOUT`, because the effect is unknown; the run then requires a reconcile event. Still inside the operation queue, the server checks whether the page answers a trivial script within one second. If it does not, the session is closed (controlled recovery) and the event says so. Without this, every later call on that session would run into the same timeout.
- **An operation that never settles** at all is handled by the scheduler: the caller gets `UNCERTAIN` after the operation timeout, and after a grace period the session is closed before the queue continues.
- **Explicit shutdown** refuses queued and new work (`SHUTTING_DOWN`), lets the operation in flight settle and records it, closes the browsers and marks unfinished runs as interrupted and resumable.

## Traces and video

Both are off by default (`evidence.traces`, `evidence.video`) and are recorded per browser session, because a Chrome profile is a Playwright context.

- **Traces:** tracing starts when a session opens. When a run finishes, the part recorded so far is saved to that run's `traces/` folder and a new part starts for the next run. When a session closes, the rest goes to the unfinished run that uses it (otherwise the last run that used it). Open a trace with `npx playwright show-trace <file>`. A trace of a crashed browser is lost.
- **Video:** one `.webm` file per page in the run's `videos/` folder. A video is complete only when its page or session closes, so it is delivered to a run at that point, not when the run finishes. Video needs Playwright's ffmpeg build (`npx playwright install ffmpeg`). Without it, the session opens unrecorded and `browser_open` returns a warning.
- Each saved file is recorded as an `evidence` event.
- **Privacy:** traces contain DOM snapshots, screenshots and network requests with headers, including cookies and whatever the human typed while signing in. Videos show the screen, including sign-in pages. The UI therefore links to videos but never serves traces over HTTP; they stay in the run folder on disk. Turn these options on only for test accounts and for the time they are needed.

## Window focus

- **Logical target and window focus are separate.** Every browser tool takes an explicit `sessionId`, so automation never depends on which window is in front. `browser_switch` only marks the active session. `browser_focus` marks it too, brings the primary page to the front inside Chrome (`page.bringToFront()`), and then asks the native adapter to raise the OS window, for the human who watches the run.
- **Native activation is best effort and bounded.** `WindowFocusManager` (`src/server/browser/focus.ts`) gets the session ID, its profile directory and the page title. Its answer is `focused`, `requested`, `ambiguous`, `not_found`, `unsupported` or `failed`. An adapter that throws or takes longer than 3 s is reported as `failed`. `browser_focus` still returns `OK`, with the window state and a note: an unraised window is not a test failure.
- **Default adapter:** none. Without a platform adapter the result is `window: "unsupported"`. The Windows and macOS adapters identify the window through the profile directory (each open session has its own `--user-data-dir`), never through the process ID alone, and do not activate a window they cannot tell apart from another.
- **Auto-focus on switch (`browser.autoFocusOnSwitch`, default off):** `browser_switch` starts the focus request and returns at once with `focus: "requested"`. It does not wait for the window, and it does not hold up calls for other sessions.

### Windows adapter (`src/server/browser/focusWindows.ts`)

- **Binding:** Koffi, an optional dependency (`optionalDependencies`), loaded only on Windows and only on the first `browser_focus`. Koffi 3 ships its native code in prebuilt per-platform packages, so its install script does not have to run. If Koffi cannot be loaded, `browser_focus` reports `window: "unsupported"` with the reason. `browser.nativeWindowFocus: false` turns the native step off. Corporate approval of Koffi is still open (see the dependency validation task).
- **Window identity:** the top-level `Chrome_WidgetWin_1` windows are listed with `FindWindowExW`. For each owning process, the command line is read (`NtQueryInformationProcess`, class 60) and its `--user-data-dir` is compared with the session's profile directory (case-insensitive, whole path). The process ID only links the window to that command line. Hidden and untitled windows are ignored. When one process shows more than one window (a popup opened as a window), the primary page's title decides; if it does not, nothing is activated (`ambiguous`). A process whose command line cannot be read is never matched.
- **Activation:** `ShowWindow(SW_RESTORE)` when minimized, `SetForegroundWindow`, then `GetForegroundWindow` must return the same window for `focused`. Otherwise the result is `requested`: Windows lets a process take the foreground only in some situations (focus-stealing prevention). The adapter does not work around this, for example with synthetic key presses or `AttachThreadInput`.
- **Tested here:** the selection and activation logic, against an in-memory Win32 implementation (`tests/unit/focusWindows.test.ts`). The Koffi binding itself has not yet been run on Windows; that is part of the platform verification task.

### macOS adapter (`src/server/browser/focusMac.ts`)

- **Binding:** Koffi (optional, as on Windows) for the Accessibility API (`ApplicationServices`) and CoreFoundation. No Objective-C runtime and no AppleScript.
- **Permission:** the program that runs the server (Terminal, iTerm, VS Code) needs Accessibility access. The adapter checks `AXIsProcessTrusted()` first. Without the permission it does nothing and returns `unsupported`, with where to grant it: System Settings > Privacy & Security > Accessibility. It never opens the permission prompt itself.
- **Window identity:**
  - The session's browser process is found in `ps -axww -o pid=,command=`. It is the process whose `--user-data-dir=` is exactly the session's profile directory, followed by the end of the command or another argument. Helper processes (`--type=`) are skipped. More than one match is `ambiguous`.
  - The process's windows come from `AXWindows`, and the primary page's title chooses between several, as on Windows.
  - Before activating, the adapter checks that the window at the chosen index still has the same title, so a window list that changed in between is not acted on.
- **Activation:** `AXMinimized = false` when needed, then `AXRaise`, then `AXFrontmost = true` on the application. The result is `focused` only when the application is frontmost and its `AXFocusedWindow` is that window.
- **Tested here:** the process matching and the activation flow, against an in-memory implementation (`tests/unit/focusMac.test.ts`). The Koffi binding itself has not yet been run on macOS; that is part of the platform verification task.
