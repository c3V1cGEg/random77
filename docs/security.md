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

## API

API testing (plan 004) sends HTTP requests from the server. The agent never gets a credential: the human or the environment gives it to the server, the server puts it into the request, and filters remove it from everything that goes back. The end-to-end canary test is `tests/integration/api-security-e2e.test.ts`. A hostile fixture API puts unique canary values in `Set-Cookie`, a token header, the `Location` query and fragment of a 3xx chain, a token endpoint body, nested and array JSON fields with and without sensitive names, an echo, an error text and a page that shows the token. After a full run through MCP and the UI API, no canary (plain, base64, base64url or URL-encoded) is in a tool result, the run folder, the report, `api-auths.json`, the server log or a UI API answer, and `LEAK_BLOCKED` stays at 0. The test fails when one filter rule is removed (checked by hand with the `x-sensitive` schema mark).

| Requirement | How it is enforced | Tests |
|---|---|---|
| Domains | Requests, each redirect hop, Swagger pages, raw spec links and remote `$ref`s go only to `policy.allowedDomains`. Token requests may also go to `api.tokenUrls` prefixes; those hosts take no API requests. Redirects are followed by hand and checked one by one. | `api-client`, `apiSpecDiscover`, `unit/apiSpecLoader`, `api-auth-env` |
| Production and destructive operations | The same rules as for the browser: no mutation on `policy.productionDomains` unless allowed, and never an operation whose ID or path matches `policy.destructiveNamePatterns` there. | `api-client` |
| Run gate | A `GET` or `HEAD` is an observation. Other methods are mutations: only after plan approval, not while paused, not while human instructions or a revised plan wait, one per permit in step mode. A mutation that timed out after it was sent is `UNCERTAIN` and needs a reconcile. | `api-channel`, `api-run-control` |
| Auth definitions | `api-auths.json` holds no values. A field that `redact()` changes, or a field named like a credential (`client_secret`, `password`, `token`, `apiKey`), is refused. The `env` way reads only variables named in `secretEnv`. | `unit/authStore`, `api-auth-routes` |
| Credential values | In server memory only (the vault), never on disk, gone after a restart. Each value is registered for scrubbing with its base64, base64url and URL-encoded forms. The agent names an auth; the server applies it. A credential header that an auth sets is refused unless the request is an `authProbe`, and then no auth is applied. | `unit/vault`, `api-auth-env`, `api-agent-values` |
| Pasted values | The `paste` route of the UI API takes the value once, as JSON with the Origin check. No answer, error or log line contains it; a body that is not valid JSON is refused without quoting it. Test sends the check request and shows only the status and the subject. | `api-auth-routes` |
| Response filter | Headers by allow-list, credential headers by name only. Body fields by schema mark (`format: password`, `writeOnly`, `x-sensitive`, through `$ref`, `allOf`, `items`) and by name (snake case, camel case and suffixes such as `user_password`). The whole body of a token endpoint. Values through `redact()` and the vault. Text is shortened, binary is shown as type and size. The evidence file goes through the same filter. | `unit/egressFilter`, `unit/apiEvidence`, `api-events`, `api-security-e2e` |
| Values the agent sends | Fields marked by the request schema or named as sensitive are `[REDACTED]` in the intent, the event and the evidence. `{secret}` (from `secretEnv`) and `{credential}` (an auth's value) are put in by the server. Each sent sensitive value is scrubbed from that response. | `api-agent-values` |
| Checks on sensitive fields | `api_assert` and `expect` run on the server. Results for sensitive fields carry no value. `equals-credential` compares with an auth's value; `jwt-claim` shows only allowed claims and times. | `api-assert`, `api-security-e2e` |
| Captures | A captured value that is sensitive (by name, schema mark, token endpoint, `redact()`, the registry or a sent value) is sealed: the agent gets its name only and can use it as `{var}` or as an auth, but cannot type it into a page. Sealed values are dropped when the run ends and are not written to replay drafts. | `api-capture` |
| Final check | Every tool result passes `scrubSecrets()` last. A registered value found there is a filter defect, counted and logged as `LEAK_BLOCKED`. | `final-scrub`, `api-security-e2e` |
| Config | A value in the config file that `redact()` changes stops the server with a clear error; name an environment variable in `secretEnv` instead. | `unit/config` |

## Limits

- The API response filter knows credentials by schema mark, by field name, by token endpoint and by registered value. A credential in a field with a neutral name and no schema mark, for example a value in free text, is not found unless the server registered it. Mark such fields with `x-sensitive: true` in the spec.
- Redaction is pattern based. It catches common credential formats and `name=value` pairs with names like password, token or secret, but not every secret (for example a password typed into a free-text field and echoed by the page). The agent types credentials only when the user lets it sign in; give it test accounts, not personal ones.
- Any program on the machine can reach the loopback port and use the server, as with any local development server. It is meant for a single-user workstation; do not run it on a shared host.
- The browser itself is not sandboxed beyond Chrome's own sandbox. The server does not restrict where the human browses in the visible window.
