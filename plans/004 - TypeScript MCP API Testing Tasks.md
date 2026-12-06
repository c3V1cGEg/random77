# Tasks — 004 TypeScript MCP API Testing

Source plan: [004 - TypeScript MCP API Testing Implementation Plan.md](./004%20-%20TypeScript%20MCP%20API%20Testing%20Implementation%20Plan.md). Section references (§) point to that plan.

## Working rule — mandatory

After you finish **each** task:

1. Mark the task done in this file (`- [ ]` → `- [x]`).
2. Commit the task's changes and this file update in one commit. The commit message describes the change. It must not contain task IDs or Claude/AI attribution lines.
3. Push the commit to `origin` before you start the next task.
4. Never start Claude Code or another agent to verify a task (`claude -p`, an agent harness, a script that runs one). A check that needs a real client is a manual step for a person (`docs/manual-testing.md`).

Do not mark a task done until its "Done when" is verified (type-check, build, relevant tests).

## Credential rule — mandatory

- Tests use fake identity providers, fake APIs and canary values that the test makes. Never a real account, token or identity provider.
- Never write a real credential in a test, a fixture, a config example or a document.
- A task that adds a way for data to reach the agent adds the canary check for it in the same commit.

---

## Phase 1 — Foundation (§3, §4, §5, §8)

- [ ] **A1. Configuration.** Add the `api` section (no spec list: specs are found at run time, §4.1), `timeouts.apiRequestMs`, top-level `secretEnv` (alias `replay.secretEnv`) and `"api"` in `mcp.toolsets` (§14). Refuse a config field that holds a credential-like value. Update `docs/configuration.md`.
  Done when: schema unit tests for defaults, the alias and the refusal pass.

- [ ] **A2. Spec loader.** `src/server/api/spec/loader.ts`: JSON and YAML, OpenAPI 3.0 and 3.1, Swagger 2.0 converted to 3.0 (D-A6), local and same-host `$ref`, remote `$ref` only on allowed hosts, cycles kept.
  Done when: unit tests with fixtures in `tests/fixtures/api/` cover each case, including a 2.0 spec, a cyclic schema and a `$ref` to a host that is not allowed.

- [ ] **A2a. Raw link from Swagger.** `spec/discover.ts`: a raw link is used as it is. A Swagger UI page is opened in a background page in a temporary headless context. The raw link under the title and the entries of the definition selector are read from the page. Each raw link is downloaded. A page without a raw link is an error (§4.1).
  Done when: integration tests against fixture Swagger UI pages (one definition, several definitions, Swagger 2.0) find all specs, and a page without a link gives the error.

- [ ] **A2b. Spec store.** `spec/store.ts`: revisions by `info.version`, the hash guard (`1.4.2+a1b2c3`), no version, retention, revisions in use kept (§4.2).
  Done when: unit tests cover a new version, the same version with the same content, the same version with new content, and no version.

- [ ] **A3. Operation index and compact views.** `spec/index.ts`: rows, filters, pagination, one operation with `$ref` expanded to depth 3, one schema. Long descriptions and `x-` fields are dropped (§4.3).
  Done when: unit tests check the views and their size limits on a large fixture spec.

- [ ] **A4. Spec tools.** `api_spec_discover`, `api_spec_load`, `api_specs`, `api_operations`, `api_operation`, `api_schema` in `src/server/mcp/tools/api.ts`. The `api` toolset in `toolsets.ts`.
  Done when: integration tests over MCP pass. The core tool list test is unchanged.

- [ ] **A5. API channel in `execute()`.** Add `channel` to `OpRequest` (§5.1). Only a browser channel watches dialogs and recovers pages. No change in browser tool behavior.
  Done when: all existing tests pass, and a unit test runs an API-channel operation through the scheduler and the gate.

- [ ] **A6. HTTP client.** `src/server/api/client.ts` with `APIRequestContext`: base URL and path parameters, query, JSON/form/multipart/text bodies, manual redirects with the policy per hop, production and destructive rules, TLS options, timeouts, `maxResponseBytes`, rate limit, network error codes (§5.3, §5.4).
  Done when: integration tests against a local fixture server cover each rule.

- [ ] **A7. `api_request` without auth.** Kind by method, `expect`, `select`, body summaries, schema check against the documented response, `undocumented-status` (§5.5). Header allow-list already active (§6.6, 1).
  Done when: integration tests cover the gate (`BLOCKED` before plan approval, while paused, during reconcile; `GET` as an observation), `UNCERTAIN` after a sent timeout, and the result size.

- [ ] **A7a. Run control for API steps.** The gate for every `api_*` tool with a run. Pause lets a sent request settle (`PAUSE_REQUESTED` → `PAUSED`). Stop is terminal and removes run-scoped credentials. Step mode: one request per permit. Instructions, `REPLAN_REQUIRED` and reconcile block mutations. The "in flight" mark makes an interrupted request `UNCERTAIN` after a restart (§5.6).
  Done when: integration tests cover each row of the §5.6 table, with a slow fixture endpoint for pause and stop during a request.

- [ ] **A8. Events and evidence.** `data.http`, `data.intent`, assertion events for `expect`, the evidence file `api/<seq>-<name>.json` (§8.2). `run.json` records the spec revisions used. A run keeps its revision when a newer one appears.
  Done when: unit tests check the event data and that the evidence file is served as `text/plain`.

- [ ] **A9. Final scrub in `toCallResult()`.** Run `scrubSecrets()` on every serialized tool result. Log `LEAK_BLOCKED` with no value and count it (§6.6, 5). This also closes the gap for `browser_snapshot` text (§2).
  Done when: a unit test registers a value, shows it on a fixture page and checks that `browser_snapshot` does not return it.

- [ ] **A10. Timeline rows.** The UI shows API events as `METHOD path → status · ms · auth` and opens the redacted evidence in a JSON view (§8.3).
  Done when: UI tests pass. A check at 390 px and at 1440 px in a browser shows no overflow.

## Phase 2 — Credential boundary (§6)

- [ ] **A11. Vault.** `src/server/api/auth/vault.ts`: values in memory only, state, expiry, allowed claims, registration of each value with its base64 and URL-encoded forms, `forget` (§6.1, §6.6, 3).
  Done when: unit tests check registration, expiry and that `forget` removes the value.

- [ ] **A12. Environment-based auths.** `api-key`, `basic`, `bearer-env`, `client-credentials` with refresh before expiry; `apply` rules; link to `securitySchemes` in `api_operation` (§6.2, §6.3).
  Done when: integration tests with a fake token endpoint pass, and the token endpoint body is never returned.

- [ ] **A13. Egress filter.** `src/server/api/filter.ts`: header allow-list, body fields by schema mark and name, token endpoint rule, value scrub, non-JSON bodies (§6.6).
  Done when: unit tests cover each rule.

- [ ] **A14. Values the agent sends.** Sensitive request fields recorded as `[REDACTED]`. `authProbe`. Echo scrub for the same request. `{ secret }` and `{ credential }` values (§6.5).
  Done when: integration tests check the event, the evidence and the echo.

- [ ] **A15. Server-side checks.** `api_assert` and `expect` checks: `exists`, `not-exists`, `matches`, `jwt-claim`, `equals-credential`, length. Results for sensitive fields carry no value (§6.6).
  Done when: integration tests pass for each check on a sensitive and a normal field.

- [ ] **A16. Captures and sealed variables.** `api_capture`, sealed variables, `auth: { var }`, refusal to type a sealed variable in a browser step. `browser_capture` of a token value becomes sealed (§6.7, §6.8).
  Done when: integration tests cover a login endpoint, a sealed token and its use in the next request.

- [ ] **A17. `manual` auth and the paste route.** UI API route (JSON, Origin check) and the auth panel with **Paste token** and **Forget** (§6.3, §8.3).
  Done when: HTTP security tests and UI tests pass. The panel never renders a value.

- [ ] **A18. Canary end-to-end test.** `tests/integration/api-security-e2e.test.ts` with the hostile fixture API (§15). It checks tool results, the run folder, the report, the server log and `LEAK_BLOCKED == 0`.
  Done when: the test passes and fails if one filter rule is removed (check this once by hand, then restore).

- [ ] **A19. Security documentation.** The API table in `docs/security.md`. The API section in `docs/authentication.md`. A new `docs/api-testing.md` and `docs/api-decisions.md` with D-A1 to D-A9 as decided.
  Done when: the documents match the code and the tests they name exist.

## Phase 3 — Human sign-in (§6.4)

- [ ] **A20. Internal auth sessions.** Sessions with the `auth-` prefix. Agent browser tools refuse them (`BLOCKED`, `POLICY`). They do not count against `browser.maxSessions` for agents (one per auth).
  Done when: integration tests check the refusal for each browser tool.

- [ ] **A21. `oauth-pkce`, loopback mode.** Discovery, PKCE, `state` and `nonce`, the `/auth/callback` route, code exchange, refresh, silent sign-in (§6.4).
  Done when: an integration test with a fake identity provider (in the test process) and a headless window completes the flow. A wrong or used `state` is refused.

- [ ] **A22. `oauth-pkce`, intercept mode.** `page.route()` on the registered redirect URI and the static answer page.
  Done when: the same test passes in intercept mode, and the application server gets no request on its callback.

- [ ] **A23a. Spec behind a sign-in.** `api_spec_discover` with `session` or `auth`. The background page opens in the session's context, which the agent cannot reach. The raw link is downloaded with the session's cookies or the auth (§4.1, 3).
  Done when: an integration test finds a spec behind a cookie sign-in, and no cookie value is in the result.

- [ ] **A23. `browser-traffic` and `browser-cookies`.** Header capture from the first page request to the configured origin. Requests through `BrowserContext.request` for cookies (§6.3).
  Done when: integration tests pass with the demo app extended by a token API and a cookie API.

- [ ] **A23b. Human requests as interventions.** Watch the visible sessions' requests to the hosts of the loaded specs. Record them as `intervention` events with redacted bodies. A human mutation requires a reconcile. A request outside a pause gets a timeline warning (§5.6).
  Done when: an integration test sends a request from a fixture Swagger page during a pause, and the agent's next mutation is `BLOCKED` (`RECONCILE_REQUIRED`).

- [ ] **A24. Run waiting for a sign-in.** `api_auth_request`, `api_auth_status`, `AUTH_REQUIRED`, the `auth.*` events, `apiAuths` in `run.json`, the banner and **Sign in** in the auth panel (§8).
  Done when: integration and UI tests cover request, success, timeout and expiry.

- [ ] **A25. Password fields in snapshots.** Check that `browser_snapshot` never shows the value of a password field. Mask it if it does (§6.8).
  Done when: a test with a filled password field passes.

## Phase 4 — Strategies, reporting and knowledge (§9, §10, §11, §13)

- [ ] **A26. Skill.** `SERVER_INSTRUCTIONS` line, `SKILL.md` 1.4.0, `references/api/workflow.md`, `references/api/credentials.md`, `references/strategies/api-contract.md`, the "On an API" paragraph in each strategy, and the plan and report templates (§13).
  Done when: the skill bundle tests pass and `get_testing_skill` installs the new files.

- [ ] **A27. Report.** API steps to reproduce with `curl` placeholders, expected and actual for API checks, auths per case, the API coverage section, contract deviations with the spec pointer (§10).
  Done when: report unit tests pass, including a check that no placeholder holds a value.

- [ ] **A28. `api-standard` rules.** `RuleKind`, the folder, validation, index and search. The rule reference to `spec` and `operationId` (§11).
  Done when: knowledge unit tests pass with a fixture rule.

- [ ] **A29. Suggested inputs.** The server computes boundary and negative values from a schema and returns them with `api_operation` on request. It sends nothing (D-A7).
  Done when: unit tests cover strings, numbers, enums, arrays, formats and dates.

## Phase 5 — Replay and UI completion (§12, §8.3)

- [ ] **A30. Scenario steps.** `api_request`, `api_assert`, `api_capture` steps, `roles[].authId`, `environment.apis`, validator rules for literal credentials (§12).
  Done when: validator unit tests pass, and old revisions stay valid.

- [ ] **A31. Recorder and preflight.** Steps from `data.intent`. Redacted values become gaps. The preflight checks base URLs, auths and the spec revision. A human auth becomes a checkpoint.
  Done when: replay integration tests record and replay a run with browser and API steps.

- [ ] **A32. `API` page.** `/api-specs` with specs, source URLs, revisions, warnings, problems, **Refresh**, **Add** and coverage per spec (§8.3).
  Done when: UI tests pass. A browser check at 390 px and at 1440 px shows no overflow.

- [ ] **A33. Spec diff for regression.** Changed, added and removed operations between two spec revisions, available to the agent in compact form (§9, regression).
  Done when: unit tests with two fixture revisions pass.

- [ ] **A34. Manual test steps.** `docs/manual-testing.md`: a real client, a test identity provider, and the checks a person does (§17).
  Done when: the steps are complete for each acceptance criterion that needs a person.
