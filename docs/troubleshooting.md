# Troubleshooting

## Starting the application

| Symptom | Cause and fix |
|---|---|
| `Invalid configuration in …` and exit code 2 | The configuration file has an unknown key or an invalid value. The message lists each problem with its path, for example `policy.allowedDomains.0`. See `docs/configuration.md`. |
| `port 47821 … is already in use` | The application is probably already running: open the UI URL it printed. Otherwise choose another `server.port` and change the URL in `.mcp.json` to match. |
| `fatal: …` with a stack trace | An unexpected error. Start again with the same configuration and keep the output for the report. |

## Connecting Claude Code

| Symptom | Cause and fix |
|---|---|
| `/mcp` shows the server as failed, or 401 | `BROWSER_TESTING_MCP_TOKEN` is not set in the shell that started Claude Code, or it holds an old token. Export it from `<dataDir>/mcp-token` and start Claude Code again. Deleting the token file creates a new token at the next start. |
| 403 `forbidden host` or `forbidden origin` | The request did not come to a loopback address with the configured port, for example through a proxy or a different host name. Use the URL printed at start. Set `NO_PROXY=127.0.0.1,localhost` if a proxy is configured. |
| Connection refused | The application is not running, or listens on another port. Claude Code does not start it. |
| The tools are missing in Claude Code | The project's `.mcp.json` was not approved. Check with `/mcp`. |

## Browser sessions

| Code or symptom | Cause and fix |
|---|---|
| `LAUNCH_FAILED` | Chrome could not start. Is Google Chrome installed? On Linux without a display, use `xvfb-run` or `browser.headless: true`. For another Chromium, set `browser.executablePath`. |
| `PROFILE_IN_USE` | Another session, or another instance of the application, uses this profile. Close that session, or use another profile. A lock left by a crashed process on the same computer is taken over automatically. |
| `MAX_SESSIONS` | `browser.maxSessions` are open. Close one with `browser_close`, or raise the limit. |
| `SESSION_CLOSED` | The window was closed, Chrome crashed, or the server closed a page that stopped responding. The timeline says which. Reopen with `browser_open`. Cookies written shortly before a crash may be lost, so check the sign-in. |
| The login page appears in every run | The site keeps the sign-in in a session cookie, or the profile folder is cleaned. Use `profiles[].dir` on a persistent disk. Session cookies end with the browser. |
| The window does not come to the front | See `docs/window-focus.md`. It never affects the test. |
| `browser_open` returns a warning about video | Playwright's ffmpeg is missing: `npx playwright install ffmpeg`. The session runs without video. |

## Tool results the agent reports

| Code | Meaning | What to do |
|---|---|---|
| `BLOCKED` with `POLICY` | Domain not allowed, production page, destructive action on production, or the page left the allowed domains. | Change `policy` if the target is legitimate; otherwise this is the intended protection. |
| `BLOCKED` with `PAUSED`, `PAUSE_REQUESTED`, `STOPPED` | The human paused or stopped the run in the UI. | Resume or step in the UI. |
| `BLOCKED` with `PLAN_NOT_APPROVED`, `REPLAN_REQUIRED`, `INSTRUCTIONS_PENDING` | Interactive run: the plan, a change or an instruction waits for approval or acknowledgement. | Approve the plan in the UI, or let the agent read and acknowledge the instructions. |
| `DIALOG_PENDING` | A JavaScript dialog is open. | The agent answers it with `browser_handle_dialog`, or the human closes it in Chrome. |
| `UNCERTAIN`, then `RECONCILE_REQUIRED` | An action may or may not have taken effect (timeout after input was sent, crash). | The agent inspects the page and records a `reconcile` event before changing anything else. |
| `NOT_ATTACHED`, `ATTACHED_ELSEWHERE` | The agent is not attached to the run, or another agent holds it. | Attach with `test_run_attach`. Taking over a run held by a live agent needs `takeover: true`, only when the human asked. |
| `STALE_REF`, `CROSS_SESSION_REF`, `AMBIGUOUS_TARGET` | The element reference is from an older snapshot or another session, or the target matches several elements. | Take a new snapshot; use a more specific target. |
| `SHUTTING_DOWN` | The application is stopping. | Start it again; the run can be resumed. |

## Runs and the UI

| Symptom | Cause and fix |
|---|---|
| The UI shows `401` | The UI page was opened from an old tab after a restart. Reload it from the URL printed at start. |
| A run is `interrupted` after a restart | Expected. The agent continues it with `test_run_list` and `test_run_attach`; nothing is replayed. |
| A run stays `active` without an agent | The agent disconnected. Its hold ends after `timeouts.attachmentLeaseMs`; the human can also stop the run in the UI. |
| The report has no screenshots or traces | Screenshots are taken when the agent asks for them. Traces and video are off by default (`evidence`). Traces are not linked in the UI; open them with `npx playwright show-trace <run folder>/traces/<file>`. |

## Diagnostics

The application writes diagnostics to standard error and the concise start lines to standard output. Each run's timeline is in `<artifactRoot>/<run folder>/steps.jsonl`, one JSON event per line, with secrets redacted.
