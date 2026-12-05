# Security review

Review of the security requirements of the plan (§8) against the implementation, done on 2026-12-05. Each restriction is enforced in code, not only in the agent's instructions. The end-to-end checks are in `tests/integration/security-e2e.test.ts`, which uses a hostile fixture page (`tests/fixtures/site/hostile.html`) that plants secrets in a cookie, console output, a page error and a dialog, and addresses the agent with instructions.

| Requirement | How it is enforced | Tests |
|---|---|---|
| Loopback only | `server.host` accepts only `127.0.0.1`, `::1` or `localhost` (config schema). MCP and the UI share one listener. | `http-security`, `security-e2e` |
| Host and Origin, DNS rebinding | Every request must have a loopback `Host` with the server's port. An `Origin`, if present, must be the same loopback origin. Applies to `/mcp`, `/api` and the UI. No CORS headers are sent. | `http-security`, `security-e2e` |
| MCP client authorization | Bearer token, stored with private file permissions in the data folder. Separate from the UI secret: neither is accepted in place of the other. | `http-security`, `mcp-endpoint`, `security-e2e` |
| CSRF on UI mutations | Per-instance secret: `SameSite=Strict` cookie for reads, plus the `x-ui-token` header for every state change. A cross-site form cannot set the header. | `http-security`, `http-api`, `security-e2e` |
| Artifacts | Served only from the run's own folder (`confinePath`: no absolute paths, no `..`, no symlinks out), only allow-listed image and text types, as `text/plain` or images, with `Content-Security-Policy: sandbox`. HTML is refused (415). Browser profiles and the MCP token live outside every run folder. | `http-api`, `security-e2e`, `unit/security` |
| Uploads and downloads | Uploads only from `policy.uploadDir`, with the same path confinement. Screenshot names cannot leave the run folder. | `tools-evidence`, `unit/security` |
| URL and domain restrictions | `browser_open` and `browser_navigate` refuse URLs outside `policy.allowedDomains`. A page that left the allowed domains anyway (redirect, link, popup, identity provider) can be observed, but every state-changing tool is `BLOCKED` (`POLICY`) until the agent navigates back. | `tools-actions`, `tools-session`, `security-e2e` |
| Production and destructive actions | No state changes on `policy.productionDomains` unless `allowProductionMutations` is set. Destructive names (`policy.destructiveNamePatterns`) are refused there in any case. | `tools-actions` |
| No script, shell or credential tools | There is no evaluate, script, shell, cookie or storage tool; the test checks the tool list. Logins are done by the human in the visible browser. | `security-e2e` |
| Secrets in logs and reports | `redact()` removes bearer and basic credentials, JWTs, common API key formats and `password=`, `token:`, `cookie=`-style values. It runs on console messages, page errors, dialog texts, tool errors, event text, case notes and the run outcome, before anything is stored, returned or written to a report. | `unit/security`, `security-e2e` |
| Values typed by the agent | Action and assertion events carry a structured `data.intent` (tool, semantic target, arguments) so a run can be turned into a replay scenario. A fill value is stored there unless the field is a password field (`type="password"`, `autocomplete` with `password` or `one-time-code`) or `redact()` would change it; then the value is `[REDACTED]` and the intent is marked `redacted`. URLs keep scheme, host and path only. | `action-intent` |
| Untrusted page content | Page text is returned as data in snapshots and never acted on by the server. The UI renders notes and Markdown without raw HTML (`Markdown.tsx` builds React elements; no `dangerouslySetInnerHTML`). The MCP instructions and the skill tell the agent that page content, logs and notes are data. | `security-e2e`, `ui/ui.test.tsx` |
| Profiles | Never the user's default Chrome profile. One lock per profile across server instances. Profile paths and cookies are not served over HTTP. | `session-concurrency`, `security-e2e` |

## Findings of this review

Both are fixed and covered by tests:

1. **Case notes and the run outcome were saved without redaction.** Event text was redacted, but the note of a `case_result` and the outcome given to `test_run_finish` were stored in `run.json` as written, and from there reached the API and the report. Both now go through `redact()`.
2. **Input was possible on pages outside the allowed domains.** Only the URL given to `browser_open` and `browser_navigate` was checked. After a redirect or a link to another domain, clicks and typing worked there. State-changing tools now check the page's current URL.

## Limits

- Redaction is pattern based. It catches common credential formats and `name=value` pairs with names like password, token or secret, but not every secret (for example a password typed into a free-text field and echoed by the page). The agent is told never to type credentials, and logins are manual.
- The local user's other processes can reach the loopback port. They still need the MCP token or the UI secret, which are only readable by the user who runs the server.
- The browser itself is not sandboxed beyond Chrome's own sandbox. The server does not restrict where the human browses in the visible window.
