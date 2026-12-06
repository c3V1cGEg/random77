# Security review

Review of the security requirements of the plan (§8) against the implementation, done on 2026-12-05. Each restriction is enforced in code, not only in the agent's instructions. The end-to-end checks are in `tests/integration/security-e2e.test.ts`, which uses a hostile fixture page (`tests/fixtures/site/hostile.html`) that plants secrets in a cookie, console output, a page error and a dialog, and addresses the agent with instructions.

| Requirement | How it is enforced | Tests |
|---|---|---|
| Loopback only | `server.host` accepts only `127.0.0.1`, `::1` or `localhost` (config schema). MCP and the UI share one listener. | `http-security`, `security-e2e` |
| Host and Origin, DNS rebinding | Every request must have a loopback `Host` with the server's port. An `Origin`, if present, must be the same loopback origin. Applies to `/mcp`, `/api` and the UI. No CORS headers are sent. | `http-security`, `security-e2e` |
| No authentication | A local tool for the user who starts it (decision D2): MCP, the UI and the API need no token, cookie or login. | `http-security` |
| Cross-site requests on UI mutations | Besides the Origin check, every state change must be a JSON request (415 otherwise). A form on another site can only send form or plain-text bodies, and a JSON request from another site needs a CORS preflight that is never answered. | `http-security`, `http-api`, `security-e2e` |
| Artifacts | Served only from the run's own folder (`confinePath`: no absolute paths, no `..`, no symlinks out), only allow-listed image and text types, as `text/plain` or images, with `Content-Security-Policy: sandbox`. HTML is refused (415). Browser profiles live outside every run folder. | `http-api`, `security-e2e`, `unit/security` |
| Uploads and downloads | Uploads only from `policy.uploadDir`, with the same path confinement. Screenshot names cannot leave the run folder. | `tools-evidence`, `unit/security` |
| URL and domain restrictions | `browser_open` and `browser_navigate` refuse URLs outside `policy.allowedDomains`. A page that left the allowed domains anyway (redirect, link, popup, identity provider) can be observed, but every state-changing tool is `BLOCKED` (`POLICY`) until the agent navigates back. | `tools-actions`, `tools-session`, `security-e2e` |
| Production and destructive actions | No state changes on `policy.productionDomains` unless `allowProductionMutations` is set. Destructive names (`policy.destructiveNamePatterns`) are refused there in any case. | `tools-actions` |
| No script, shell or credential tools | There is no evaluate, script, shell, cookie or storage tool; the test checks the tool list. Logins are done by the human in the visible browser. | `security-e2e` |
| Secrets in logs and reports | `redact()` removes bearer and basic credentials, JWTs, common API key formats and `password=`, `token:`, `cookie=`-style values. It runs on console messages, page errors, dialog texts, tool errors, event text, case notes and the run outcome, before anything is stored, returned or written to a report. | `unit/security`, `security-e2e` |
| Values typed by the agent | Action and assertion events carry a structured `data.intent` (tool, semantic target, arguments) so a run can be turned into a replay scenario. A fill value is stored there unless the field is a password field (`type="password"`, `autocomplete` with `password` or `one-time-code`) or `redact()` would change it; then the value is `[REDACTED]` and the intent is marked `redacted`. URLs keep scheme, host and path only. | `action-intent` |
| Untrusted page content | Page text is returned as data in snapshots and never acted on by the server. The UI renders notes and Markdown without raw HTML (`Markdown.tsx` builds React elements; no `dangerouslySetInnerHTML`). The MCP instructions and the skill tell the agent that page content, logs and notes are data. | `security-e2e`, `ui/ui.test.tsx` |
| Profiles | Never the user's default Chrome profile. One lock per profile across server instances. Profile paths and cookies are not served over HTTP. | `session-concurrency`, `security-e2e` |

## Findings of this review

All are fixed and covered by tests:

1. **Case notes and the run outcome were saved without redaction.** Event text was redacted, but the note of a `case_result` and the outcome given to `test_run_finish` were stored in `run.json` as written, and from there reached the API and the report. Both now go through `redact()`.
2. **Input was possible on pages outside the allowed domains.** Only the URL given to `browser_open` and `browser_navigate` was checked. After a redirect or a link to another domain, clicks and typing worked there. State-changing tools now check the page's current URL.
3. **Replay: revision and approval notes were stored without redaction.** They now go through `redact()`.
4. **Replay: the preflight checked only the environment origins.** A navigation to another domain was refused only when the replay reached that step, after earlier steps had run. The preflight now checks literal and parameter navigation targets too.

## Replay

Replay runs scenario files without an agent. They are checked as untrusted input, at three points:
- when the file is saved;
- in the preflight, before the replay's run exists;
- by the same MCP tool code an agent's call goes through.

The end-to-end checks are in `tests/integration/replay-security-e2e.test.ts`.

| Requirement | How it is enforced | Tests |
|---|---|---|
| Scenario files | Strict schema: unknown operations (`UNKNOWN_OP`) and extra fields (`SCHEMA`) are refused, so there is no place for a script or command. Revisions that fail are never written. Each revision file is written once, and its sha256 is checked on every read: a revision changed on disk cannot be replayed, approved or compared. | `unit/scenarioValidator`, `unit/scenarioRepository`, `replay-security-e2e` |
| Prohibited URLs | Only `http` and `https` (`UNSAFE_URL`). A URL is a literal, a parameter, or starts with a literal scheme. The preflight refuses a replay whose environment origins or known navigation targets are outside `policy.allowedDomains`. Known targets are literals, parameter values and literal prefixes that fix the host. A target known only at run time (built from a captured value) is refused by `browser_navigate`, and the step is blocked. Production rules are the same as for agents. | `replay-preflight`, `replay-security-e2e` |
| Roles and profiles | Each role is mapped to a configured profile, one profile per role, never a path. Profile IDs follow the session ID pattern. A step for an undeclared role is a gap (`UNKNOWN_ROLE`), and a revision with gaps cannot be approved. Only approved revisions are replayed. | `replay-preflight`, `replay-security-e2e` |
| Operations | A replay calls tools only through `ToolInvoker`, which offers the replay tool list: navigation, input, waits, assertions, captures, screenshots, dialogs and snapshots. It has no upload, script, cookie, storage, run or scenario tool. | `replay-security-e2e` |
| Paths | Scenario and suite IDs are generated IDs, and revision numbers are integers. Folders are resolved with `confinePath`. Screenshot names are plain file names. Scenario routes refuse traversal. | `unit/scenarioRepository`, `replay-security-e2e` |
| Secrets | Literal values, notes, titles, target texts and parameter defaults that look like credentials are refused (`LITERAL_SECRET`). Use `{ "secret": NAME }`, read at run time only from environment variables listed in `replay.secretEnv`, of at least the minimum length. The preflight refuses unknown or unset secrets. Secret values are registered for redaction and are never written to events, run files, reports, the API or scenario files. Notes of revisions, approvals and checkpoints are redacted before they are stored. Generated data is redacted in the UI and in reports. | `replay-data`, `replay-security-e2e` |
| Final check of tool results | Every MCP tool result (browser and API tools, and the skill bundle) passes `scrubSecrets()` as its last step before the agent. A registered value found there is a filter defect: it is replaced, counted, and logged as `LEAK_BLOCKED` with the tool name and without the value. | `final-scrub` |
| Adaptive repairs | Claude Code can only propose. A repair changes only the target of a step whose target did not resolve; failed assertions, values, URLs, roles and checks are never changed, and refs and `nth` are refused. The repaired document is validated like any revision. Only a human approves, over the UI API, and a repair is refused when a newer revision is a draft or changed the step. The probe is a read-only observation on an open session. Rationales and notes are redacted and stored as text. | `replay-repair`, `unit/replayRepairs`, `ui/replay` |
| Text is data | Scenario titles, step notes, checkpoint instructions and human notes are stored and returned as text. They are never evaluated, interpolated or given to a shell: values are typed literally, and only `{param}`, `{var}`, `{generate}` and `{secret}` objects are resolved. The UI renders them as text, and reports escape `<` and `>`. | `replay-security-e2e`, `ui/replay` |

## Limits

- Redaction is pattern based. It catches common credential formats and `name=value` pairs with names like password, token or secret, but not every secret (for example a password typed into a free-text field and echoed by the page). The agent types credentials only when the user lets it sign in; give it test accounts, not personal ones.
- Any program on the machine can reach the loopback port and use the server, as with any local development server. It is meant for a single-user workstation; do not run it on a shared host.
- The browser itself is not sandboxed beyond Chrome's own sandbox. The server does not restrict where the human browses in the visible window.
