**Phase 4 — Draft implementation plan.** Add API testing to the local TypeScript MCP server. The agent tests HTTP APIs with the same principles as browser tests: one operation per tool call, human-observable runs, run control, evidence, reports, replay and knowledge. An OpenAPI document describes the API. The MCP server sends the requests. The agent decides what to send through MCP tools. This plan extends plans 001, 002 and 003. It does not change them.

# 1. Objective and boundaries

The objective: an agent tests an API as it tests a web UI today. Concretely:

- The agent reads the API description from an OpenAPI document, in small parts.
- The agent sends one request per tool call and examines the result before it does the next step.
- The server enforces the policy, the run gate and the credential boundary.
- The run, the timeline, the report, the replay and the knowledge base stay the same.

A run can contain browser steps, API steps or both. For example, a case can create an order through the API and verify it in the UI, or the reverse.

**The credential boundary is the main security requirement (§6).** When the server or the API does authentication, the server never sends authentication data back to the agent. This applies to passwords, tokens, cookies, API keys, client secrets, authorization codes and refresh tokens. The data never reaches the LLM. The agent refers to a credential by its name only (`auth: "approver"`). One exception stays: the agent can send a value of its own in a password or token field, for example to do validation tests. The server never returns that value either.

Out of scope for this phase:

- load, performance and stress tests;
- fuzzing loops that the server runs without the agent;
- GraphQL, gRPC, WebSocket and SOAP;
- tests of the identity provider itself.

# 2. Evaluation against the current code

**Reusable without change**

| Part | Where | Use for API testing |
|---|---|---|
| Runs, suites, cases, plan approval, instructions, step mode, pause, stop | `src/server/runs`, `src/server/execution/gate.ts` | The same gate admits API operations. |
| Scheduler with operation kinds and timeouts | `src/server/execution/scheduler.ts` | `GET`/`HEAD`/`OPTIONS` are observations. The other methods are mutations. |
| Tool result envelope, statuses, `UNCERTAIN` and reconcile | `src/server/mcp/tools/runtime.ts`, `src/shared/tools.ts` | The same statuses. A timeout after the request was sent is `UNCERTAIN`. |
| Domain and production policy | `src/server/security/policy.ts` | Each request URL and each redirect target is checked. |
| Redaction and registered secret values | `redact()`, `registerSecretValue()`, `scrubSecrets()` | Each credential the vault holds is registered. |
| Optional toolsets | `src/server/mcp/toolsets.ts` | A new `api` set, so the core tool list does not grow. |
| Persistent Chrome profiles and visible windows | `src/server/browser/sessionManager.ts` | The human signs in to get a token (§6.4). |
| Captured run variables | `app.runs.variables()`, `browser_capture` | A value from a response is available to later API and browser steps. |
| Report, steps to reproduce, knowledge evidence, follow-up tests | `src/server/reporting`, `src/server/knowledge` | API steps are shown in the same sections. |
| Replay: scenario files, preflight, invoker, recorder, repairs | `src/server/replay` | New API step operations (§12). |

**Gaps**

| Gap | Section |
|---|---|
| No OpenAPI loader, no operation index, no JSON Schema validation. | §4 |
| No HTTP client with policy, redirect checks and size limits. | §5 |
| No credential vault. A replay secret is the only credential the server holds today. | §6 |
| A tool result is not filtered at one central point. For example, `browser_snapshot` text does not go through `scrubSecrets()`. A token shown on a page reaches the agent. | §6.6 |
| `execute()` connects an operation to a browser session (`sessionId`, dialog watch). An API operation has no page. | §5.1 |
| No event data for HTTP exchanges. No timeline view, report section or coverage for them. | §8, §10 |
| The knowledge base knows `business` and `ui-standard` rules only. | §11 |
| The scenario format has browser steps only. | §12 |
| The skill strategies are written for a UI. | §9, §13 |

# 3. Architecture

```text
agent ──MCP──▶ api_* tools ──▶ execute() ──▶ scheduler + run gate
                                   │
                                   ▼
                    src/server/api/request.ts
                     │        │          │
           spec index│   credential vault│   HTTP client (Playwright APIRequestContext)
                     │        │          │      ├─ policy per URL and per redirect
                     │        │          │      └─ size and time limits
                     ▼        ▼          ▼
               response ──▶ egress filter ──▶ event + evidence (redacted) ──▶ tool result
                                                                     ▲
                                  toCallResult(): scrubSecrets() ────┘ (every tool, final check)
```

New modules under `src/server/api/`:

| Module | Purpose |
|---|---|
| `spec/discover.ts` | Reads the raw OpenAPI link (or links) that a Swagger UI page shows, in a background page, and downloads the specs, with a signed-in session or an auth when needed (§4.1). |
| `spec/loader.ts` | Reads OpenAPI 3.0 and 3.1 and Swagger 2.0 documents (JSON or YAML, with the existing `yaml` library). Converts 2.0 to 3.0. Resolves `$ref`. |
| `spec/store.ts` | The spec store: revisions by `info.version` with the hash guard (§4.2). |
| `spec/index.ts` | Operation index: `operationId`, method, path template, tags, summary, parameters, request body, responses, security. Compact views for tools. |
| `spec/validate.ts` | Validates request and response bodies against the schemas. Uses `ajv` (§18 D-A1). |
| `client.ts` | Sends one request through Playwright's `APIRequestContext`. Follows redirects manually and checks each one against the policy. Applies timeouts and size limits. |
| `auth/vault.ts` | In-memory credential store. Holds the values, expiry and non-secret claims. Registers each value for scrubbing. |
| `auth/flows/*.ts` | The ways to get a credential: `app-sign-in`, `spec-oauth`, `swagger`, `paste`, `env` (§6.3). |
| `auth/store.ts` | Auth definitions in `<dataDir>/api-auths.json`, without values (§6.2). |
| `console/` | The API console page and its live request list (§8.3). |
| `filter.ts` | The egress filter: headers, body fields and echoed values (§6.6). |
| `record.ts` | Writes the redacted exchange as an event and as an evidence file. |
| `coverage.ts` | Which operations and status codes a run used, compared with the spec. |
| `src/server/mcp/tools/api.ts` | The `api_*` tools. |

Why `APIRequestContext` and not `fetch`: it is already a dependency. It handles TLS options, proxies, `maxRedirects: 0` and multipart bodies. `BrowserContext.request` shares the cookie jar of a signed-in browser session. The server can call a cookie-authenticated API as that session, and the cookies never leave the server (§6.3, `app-sign-in`). A limit: it reads the whole response body. The client sets the `Accept` header and a timeout, and it stops at `maxResponseBytes` with `Content-Length` when the server sends it (§18 D-A4).

# 4. OpenAPI specs

## 4.1 Sources: discovery from Swagger

Specs are not configured. There are many APIs and they change often. A server restart or a configuration change for each API change is not acceptable. The server finds the spec at run time:

1. The agent calls `api_spec_discover { run, url }`. The URL comes from the task or from the user. It is the Swagger UI page or the raw OpenAPI link itself. The URL must match `policy.allowedDomains`. This is the only configuration that applies.
2. **The raw link is the source.** Swagger UI always shows the link to the raw OpenAPI file under the title (for example `/v3/api-docs`), and a selector when it has several definitions. The server uses that link, and only that link:
   - If the URL returns a spec document (an `openapi` or `swagger` field), it is the raw link.
   - If it is a Swagger UI page, the server opens it in a background page. It waits until Swagger UI shows the definition, and then it reads the raw link from the page (the link under the title, and the entries of the definition selector). It downloads each raw link. The page is closed. The agent cannot reach the background page.
   - There is no guessing of paths and no reading of Swagger UI scripts. A page without a raw link is an error: "no OpenAPI link found on this page; give the raw link".
3. **Swagger behind a sign-in.** If the Swagger page or the raw link needs authentication, the agent passes `session` (a signed-in browser session) or `auth` (an auth, §6). With a session, the background page opens in that session's browser context, and the raw link is downloaded with `BrowserContext.request`, which uses the session's cookies. With an auth, the vault applies the credential. No credential is copied or returned. Without `session` or `auth`, the background page uses a temporary headless context with no stored data.
4. **Several groups.** A Swagger UI with several definitions gives several raw links, and so several specs. The result lists them by name. The agent chooses the ones the task needs.
5. Each spec goes into the local spec store (§4.2). Its ID is the group name, or the `info.title` in lower case with hyphens, plus the host. Example: `orders@test.app.example`.

`api_spec_load { run, source }` stays available for a spec file the user names in the chat. The file must be inside the working folder.

Other rules:

- `$ref` to a local fragment or to a relative URL on the same allowed host is resolved. A remote `$ref` to a host that is not allowed is refused. Cycles are kept as references and are not expanded.
- **Base URL.** The base URL comes from the spec's `servers` (OpenAPI 3) or from `host` and `basePath` (Swagger 2.0). A relative server URL is resolved against the spec URL. A server that is not allowed is not used. If no server is allowed, the base URL is the origin of the Swagger URL. The agent can choose another allowed server with `server` in `api_request`.
- Swagger 2.0 documents are common behind Swagger UI. The server converts them to OpenAPI 3.0 when it loads them (D-A6). The original document is kept in the store.

## 4.2 Spec store and revisions

The server keeps the specs it found in `<dataDir>/api-specs/<spec-id>/`. Nobody edits this store by hand.

- **`info.version` is the revision key.** A spec with a new `info.version` becomes a new revision. If the version is known, the server does not change the stored revision.
- **Hash guard.** The server also computes the sha256. If the content differs but `info.version` is the same, it saves the change as `1.4.2+a1b2c3` (the version plus the first 6 characters of the hash). The run and the UI show a warning: "spec changed without a version change". This happens on development servers.
- A spec with no `info.version` uses the hash only, with a warning.
- **When the server reads the spec again.** The spec is read again on `api_spec_discover`, at the start of each run that uses it, and when the human presses **Refresh** on the `API` page. A run uses one revision from its start to its end. If a newer revision appears during the run, the run shows a notice. The run does not change its revision.
- The run records `{ id, version, sha256, sourceUrl }` for each spec it uses. A report and a replay name the exact revision. A replay preflight warns when the current revision of the spec differs from the recorded one. The spec diff (§9, regression) compares two revisions.
- `api.specRetention` (default 20) limits how many revisions the store keeps per spec. Revisions that a run or a scenario refers to are always kept.

## 4.3 Compact views for the agent

A spec can be large. The agent never gets the whole document. It reads it in small parts:

- `api_operations`: a page of rows with `operationId`, method, path, the first line of the summary, tags and the security scheme names. Filters: `tag`, `query` (text in the path, summary or ID), `method`. It is paginated.
- `api_operation`: one operation. Parameters with location, type, required, enum and limits. The request body schema and the response schemas per status code. `$ref` is expanded to a depth of 3; deeper parts are named, and the agent reads them with `api_schema`. Examples are included, but they are shortened.
- `api_schema`: one named component schema.

The views drop `description` text longer than 300 characters, vendor extensions and the `x-` fields, unless the agent asks for them.

Spec text is untrusted data, like page text. A description that tells the agent what to do is not an instruction.

# 5. HTTP execution

## 5.1 One request per tool call

`api_request` sends exactly one HTTP request. The agent names an operation (`spec` + `operationId`), or a method and a path template. The server builds the URL from the base URL, the path parameters and the query.

`execute()` gets a target that is not a browser page. `OpRequest` gets an optional `channel: { kind: "browser", sessionId, pageId } | { kind: "api", clientId }`. Only a browser channel watches dialogs and recovers a page. A browser operation and an API operation of the same run go through the same scheduler queue. Thus the timeline order is the real order.

## 5.2 Operation kind and the gate

| Method | Kind | Gate |
|---|---|---|
| `GET`, `HEAD`, `OPTIONS` | observation | Allowed while the plan waits for approval, in step mode with a permit, not while paused. |
| `POST`, `PUT`, `PATCH`, `DELETE` and others | mutation | Needs the approved plan. Blocked by pause, stop, pending instructions and reconcile. |

The method decides the kind, not the spec. A `GET` that changes data is a defect of the API. The agent can report it as a finding.

## 5.3 Policy

- The same rule as for browser testing: a URL that is not approved in advance is forbidden. Each request URL and each redirect target must match `policy.allowedDomains`. This applies to the Swagger page, the raw spec link, a remote `$ref`, the spec's servers and every API request. There is no approval at run time, by the human or by the agent. A new host needs a change of `policy.allowedDomains`. Redirects are followed manually, up to `api.maxRedirects` (default 3).
- **Token requests.** The server itself sends requests to an identity provider: OpenID discovery, the code exchange, refresh and client credentials. The target URL must match `policy.allowedDomains` or `api.tokenUrls`, a list of URL prefixes (for example `https://idp.test.example/oauth2/`). `api.tokenUrls` allows only these server-side token requests, not API requests. A token URL from the spec, from a learned sign-in or from the human that matches neither list is refused, and the panel says which list to change. The sign-in pages in the API window are not server requests: the human navigates there freely, as in the browser sign-in of plan 001.
- On a `productionDomains` host, a mutation is refused unless `allowProductionMutations` is set. `DELETE`, and an `operationId` or a path that matches `destructiveNamePatterns`, are refused on production in all cases.
- A request header the agent gives cannot be `Authorization`, `Cookie`, `Proxy-Authorization`, or a header that an auth applies. The server applies credentials. The agent can send its own value in such a header only with `authProbe: true` (§6.5).
- TLS errors are failures. `api.tls.caFile` adds a trusted CA for test environments. `api.tls.insecureHosts` turns off certificate checks for named hosts only (§18 D-A5).
- `api.maxRequestsPerMinute` (default 120) per run. This keeps an agent loop from becoming a load test.

## 5.4 Limits and errors

- `timeouts.apiRequestMs` (default 30 s). A timeout after the request was sent: `UNCERTAIN` for a mutation, `TIMEOUT` for an observation.
- `api.maxResponseBytes` (default 5 MB) is read. The rest is not read, and the result says `truncated`.
- A network error (DNS, refused, TLS) is `ERROR` with a code: `NETWORK`, `TLS`, `DNS`, `REFUSED`.
- An HTTP status is not a tool error. A 404 or a 500 is `OK` for the tool: the request was done. The agent checks the status with `expect` or `api_assert`. Thus "the tool succeeded" and "the API behaved correctly" stay separate, as for browser actions.

## 5.5 What the agent gets back

The result is compact. The agent controls its size:

```json
{ "status": "OK", "op": "o_…", "http": 201, "ms": 84,
  "headers": { "content-type": "application/json", "location": "/api/orders/ORD-1042" },
  "body": { "id": "ORD-1042", "state": "draft", "items": "[3 items]" },
  "schema": "valid",
  "credentials": ["set-cookie (2)"],
  "evidence": "api/0007-createOrder.json" }
```

- `select`: JSON pointers or simple paths (`/items/0/sku`). Only those parts are returned.
- Without `select`, objects and arrays deeper than 2 levels or longer than 10 items are summarized (`"[3 items]"`). The full body is in the evidence file, redacted.
- `schema`: `valid`, `no-schema`, or the first 5 violations against the documented response for that status. An undocumented status is reported as `undocumented-status`.
- `credentials`: the names of credential headers and fields the filter removed. Never their values.

## 5.6 Run control

All the pause, stop and human-control requirements of browser testing apply to API steps without change. The same `RunControlGate`, the same block reasons and the same tools (`test_run_wait_for_resume`, `test_run_read`, `test_run_event`) are used. Every `api_*` tool that has a `run` goes through the gate. Only the spec reading tools without a run (`api_operations`, `api_operation`, `api_schema`) are outside it, as reading documentation is.

| Control | Effect on API steps |
|---|---|
| Plan approval (interactive mode) | A mutation request is `BLOCKED` (`PLAN_NOT_APPROVED`) until the current plan revision is approved. `REPLAN_REQUIRED` blocks mutations too. |
| Pause | No new request starts. A request already sent may finish within `timeouts.apiRequestMs`: the run is `PAUSE_REQUESTED` until it settles, then `PAUSED`. The server does not abort a sent request, because an abort cannot undo what the API already did. |
| Stop | Terminal. No new request starts. A request already sent settles and is recorded. The run keeps all its evidence. Sealed variables and run-scoped credentials of the run are removed from the vault. |
| Step mode | One permit allows exactly one HTTP request. The redirects of that request are part of it. `api_assert` and `api_capture` are observations and need a permit like browser observations. |
| Human instructions | A mutation is `BLOCKED` (`INSTRUCTIONS_PENDING`) until the agent reads and acknowledges them. |
| `UNCERTAIN` | A mutation request that timed out after it was sent, or that a restart interrupted, makes the run `RECONCILE_REQUIRED`. The agent checks the state with `GET` requests, then it records a `reconcile` event. It never repeats the request blindly. |
| Agent disconnect | Automatic work stops. The server has no loop that sends requests by itself. Browser windows and the API console stay open. |
| Server restart | The run is interrupted, as for browser runs. Before a mutation request is sent, the server writes an "in flight" mark. A request with that mark after a restart is `UNCERTAIN`. Credentials are in memory only, so each auth is `missing` after a restart. The agent asks the human to click **Authorize** again before it continues. |

**The human controls the run from the browser window too.** The API console tab (§8.3) shows the run state and has **Pause**, **Resume**, **Step** and **Stop**, the same component as the run page. The human does not have to change windows to stop a run.

**Human requests are interventions.** The human can send requests during a pause, for example with **Try it out** in Swagger UI, to fix data or to get past a blocker. The server watches the requests of the visible sessions' pages to the hosts of the loaded specs. It records each one as an `intervention` event: method, path, status and redacted bodies. After a human request that changes data, the agent's next mutation is `BLOCKED` (`RECONCILE_REQUIRED`) until the agent checks the state again and records a `reconcile` event, as after a manual browser intervention. A human request while the run is not paused is recorded too, with a warning on the timeline.

The replay engine calls the same tool code, so a replay with API steps obeys the same controls.

# 6. Authentication and the credential boundary

## 6.1 Principles

- **S1.** No credential value goes from the server to the agent. This covers tool results, errors, hints, events, reports, evidence files, the UI API answers that the agent can read (`test_run_read`), knowledge evidence and scenario files.
- **S2.** The agent refers to credentials by auth name only. It never gets a handle that contains or encodes a value.
- **S3.** Credential values exist only in server memory. They are never written to disk. A server restart needs a new authentication (§18 D-A3).
- **S4.** The agent can send values of its own in credential fields (validation tests). The server records them redacted and does not return them in the result of that request.
- **S5.** A human gets credentials that need a person (sign-in, MFA, consent) in a visible Chrome window, or by pasting them in the local UI. The agent never sees that window's content.
- **S6.** Several independent layers enforce the boundary: structured filtering at the source, then the registered-value scrub of every tool result. A test proves the boundary end to end with canary values (§15).

## 6.2 Auths are created at run time

An **auth** is a named way to make requests as an identity, for example `approver`. Auths are not configured. The human creates them while the server runs, in the **Authenticate** panel of the API console (§6.4, §8.3) or of the run page. A change needs no restart. The agent cannot create or change an auth. It can only ask the human for one (`api_auth_request`, §7).

The server saves each auth definition in `<dataDir>/api-auths.json`, so the next run can use it with one click. A definition has only data that is not secret:

```json
{ "name": "approver", "role": "approver", "origin": "https://test.app.example",
  "way": "spec-oauth", "schemes": ["oauth2"],
  "oauth": { "authorizationUrl": "https://idp.test.example/authorize", "tokenUrl": "https://idp.test.example/token",
             "clientId": "orders-test-ui", "scopes": ["openid", "orders"],
             "redirectUri": "https://test.app.example/callback" },
  "apply": { "header": "Authorization", "format": "Bearer {token}" },
  "check": { "specId": "orders@test.app.example", "operationId": "getCurrentUser" } }
```

- `origin` is the API origin. An auth is used only for requests to that origin. Several specs on the same origin share their auths.
- `apply` says how the credential goes into a request: a header with a format, a query parameter or a cookie. The default comes from the way and from the spec's `securitySchemes`.
- `schemes` links the auth to the `securitySchemes` it satisfies. Then `api_operation` shows which auths an operation can use.
- A token, a refresh token, a password, a cookie, an API key or a client secret is never saved. The server refuses to save a definition with a field that `redact()` changes.
- The human can edit, copy and delete definitions in the panel.

## 6.3 Ways to get a credential

Swagger UI can have a wrong sign-in setup, so sign-in does not depend on it. The human chooses one of these ways. The panel shows them in this order:

| Way | How the server gets the credential | Human needed |
|---|---|---|
| `app-sign-in` | The human signs in to the real web application that uses the API, in a visible window. The server watches the requests that the application sends to the API origin. It takes the `Authorization` header (or a named header) from the first one, and after that from each new one. Thus a token that the application refreshes stays current while the window is open. If the API uses cookies and no auth header is seen, the server sends the requests with `BrowserContext.request` of that window's context, with its cookies. No cookie value is copied. | Yes, for the sign-in |
| `spec-oauth` | The server takes the OAuth data from the spec's `securitySchemes`: the `authorizationCode` flow URLs, or the `openIdConnectUrl`. These are usually correct even when the Swagger UI setup is wrong. The human can correct them or give an issuer for OpenID discovery. The server runs authorization code with PKCE in a visible window (§6.4). | Yes, unless the identity provider session in the profile is still valid |
| `swagger` | The server opens Swagger UI in the visible window. The human clicks **Authorize** and signs in. The server takes the token from the token endpoint response in that window, or from the `Authorization` header of the first request that Swagger UI sends to the API origin. For an API key or basic auth in Swagger UI, the human enters it there and sends one request with **Try it out**. | Yes |
| `paste` | The human gets a token in another way (a CLI, Postman, the developer tools) and pastes it in a password field in the panel. The value goes to the server once and is never shown again. | Yes |
| `env` | An API key, basic auth, a bearer token or client credentials. The human chooses the name of an environment variable from the `secretEnv` list (§14). The server reads the value from its own environment. For client credentials, the token URL comes from the spec's `clientCredentials` flow, or the human enters it. The server refreshes before expiry. | No |

**Fields learned from a working sign-in.** For `spec-oauth`, the human must give a client ID and a redirect URI that the identity provider already accepts. The server can find them. When a sign-in works in a window that the server watches (the application's sign-in with `app-sign-in`, or Swagger's with `swagger`), the server reads the request to the authorization endpoint: `client_id`, `scope`, `redirect_uri`, `audience` and the endpoint URL. It reads the token endpoint URL from the token request. It offers these values in the `spec-oauth` form of the panel. The human confirms them. Then a later sign-in needs one click. These values are not secret, but the server still does not return them to the agent.

**Testing the credential.** After each sign-in, the server sends one `GET` to the auth's check operation. By default, this is a `GET` operation that needs authentication and has no required parameters, for example `/me`. The human can choose another one. The panel shows the result, for example `200 · approver01`. A `401` or `403` makes the auth `failed`, and the panel says so at once. The subject comes from the token claims (§6.4, 6) or from the allowed fields of the check response.

**Expiry.** The server refreshes silently when it can (a refresh token, client credentials, `app-sign-in` traffic, cookies). Otherwise the auth becomes `expired`, and the next request that needs it is `BLOCKED` with reason `AUTH_REQUIRED`. The human clicks **Authenticate** on the auth again, and the same way runs with the saved fields.

**Restart.** Credential values are in memory only (S3). After a restart, each auth is `missing` until the human authenticates again. The saved definitions stay.

## 6.4 Human sign-in in the API window

Each run with API steps has one **API window**: a visible Chrome window of an internal session (§6.4, rules). Its first tab is the API console (§8.3). Each sign-in opens in a new tab of this window, so the human sees the run, the requests and the sign-in in one place.

This is the flow:

1. The agent calls `api_auth_request { run, auth: "approver", role, reason }`. Or the human presses **Authenticate** in the console or the run page. If the auth does not exist, the panel opens a new auth form with the name and role filled in, and the human chooses the way.
2. The server records an `auth.requested` event and sets the run to wait for a human, as for a checkpoint. The console and the run page show a banner: "API sign-in needed: approver (approver role)".
3. The server opens the sign-in tab for the chosen way: the application (`app-sign-in`), the authorization URL (`spec-oauth`), Swagger UI (`swagger`), or nothing (`paste`, `env`). For `spec-oauth`, the server makes the authorization URL with `state`, `nonce` and a PKCE challenge.
4. The human signs in, with SSO and MFA, and gives consent.
5. For `spec-oauth`, the identity provider redirects to the redirect URI:
   - **Intercept (default).** The URI is a redirect URI that the identity provider already accepts, usually the application's own. The server intercepts it in that tab with `page.route()`. The request never goes to the application. The server answers with a static page: "Signed in. You can close this tab."
   - **Loopback.** The URI is `http://127.0.0.1:<port>/auth/callback`, and the MCP server receives it. Use this when the client at the identity provider allows a loopback redirect.
   - The server checks `state` and exchanges the code with the PKCE verifier. Some identity providers accept the code of a single-page application client only from its own origin (for example Microsoft Entra ID). The server then sends the token request with the `Origin` of the redirect URI.
6. The server stores the credential in the vault and sends the check request (§6.3). It records `auth.acquired` with non-secret data only: the auth name, the way, the expiry, the scopes, the check result, and the subject and roles claims from an allow-list (`sub`, `preferred_username`, `email`, `roles`, `groups`, `scope`). The agent uses them to verify the identity before role-sensitive steps, as it verifies the visible account in the UI.
7. The server closes the sign-in tab (not for `app-sign-in`, whose tab stays open for refresh) and resumes the run. The agent gets the result of `api_auth_request` or `test_run_wait_for_resume`: `{ "auth": "approver", "state": "valid", "expiresIn": 3540, "subject": "approver01", "check": 200 }`.

Rules for the API window:

- It is an internal session. Its ID has a reserved prefix (`auth-`). The agent's browser tools refuse it (`BLOCKED`, `POLICY`). Thus no snapshot, URL or console text of the console or a sign-in page reaches the agent, and the agent cannot press the run controls in the console.
- It has its own persistent profile per API origin. The profile keeps the identity provider cookies, so a later sign-in often completes without the human. If the credential comes within `api.silentSignInMs` (default 5 s), no human is asked.
- Its URLs may leave `allowedDomains` (the identity provider). Navigation is free for the human there, as in the browser sign-in of plan 001.
- `state` is single-use and expires after `api.signInTimeoutMs` (default 10 min). A callback with an unknown or used `state` is refused and logged without its query.
- `app-sign-in` can also use a visible browser session of the run that the agent uses for UI tests. Then the agent can see that page, as now, but it never gets the header value that the server takes.
- Requests that the human sends in this window (for example **Try it out** in Swagger UI) are recorded as interventions (§5.6).

## 6.5 Values the agent sends

The agent can put its own values into credential fields. Examples: a wrong password on a login endpoint, an expired or malformed token, an empty API key. These rules apply:

- In a body, a field is sensitive if the request schema marks it `format: password` or `writeOnly`, or if its name matches the sensitive field names (`password`, `secret`, `token`, `apiKey`, `client_secret` and the configured `api.sensitiveFields`). The event and the evidence store `[REDACTED]` and mark the intent `redacted`, as `protectValue()` does for browser fields.
- A header the server normally sets (`Authorization`, `Cookie`, the key header of an auth) can be given only with `authProbe: true`. The request is then sent without the auth. The value is recorded as `[REDACTED]`.
- The value of a sensitive field, and its base64 and URL-encoded forms, are scrubbed from the response of that same request. Thus an endpoint that echoes the input does not return it. These values are not registered for the whole process: a short test value such as `1234` must not damage other text.
- The agent can send a real secret without knowing it: `{ "secret": "ORDERS_PASSWORD" }`, as in replay (`replay.secretEnv`, now `secretEnv` for both). Or it can send the value of an auth: `{ "credential": "approver" }` in a header for a probe, for example the token in a wrong header. The server puts the value in. The agent never sees it.

## 6.6 Egress filter

Each response goes through the filter before anything is stored or returned:

1. **Headers: allow-list.** Only these are returned and stored: `content-type`, `content-length`, `location` (through `safeUrlForLog()`), `etag`, `last-modified`, `cache-control`, `retry-after`, `allow`, `link` (URLs made safe), the `ratelimit-*` and `x-ratelimit-*` headers, `x-request-id`, `x-correlation-id`, and the names in `api.returnHeaders`. `set-cookie`, `authorization`, `www-authenticate` parameters and `proxy-*` are removed. Only their names are listed in `credentials`. Other headers are listed by name only.
2. **Body fields.** In a JSON body, a field is replaced with `"[REDACTED]"` when:
   - the response schema marks it `format: password`, `writeOnly` or `x-sensitive: true`;
   - its name matches the sensitive names, including `access_token`, `refresh_token`, `id_token`, `session`, `cookie` and `code`;
   - the response is from the token endpoint of an auth (the whole body becomes `{ "credentials": "[REDACTED]" }`).
3. **Values.** Every string goes through `redact()` and `scrubSecrets()`. The vault registers each credential value, its base64 form and its URL-encoded form. For basic auth, it registers `user:password` in base64 too.
4. **Non-JSON bodies.** Text bodies are redacted and shortened. Binary bodies give only their type and size.
5. **The final check.** `toCallResult()` runs `scrubSecrets()` on the serialized result of every MCP tool, browser tools included. It is the last point before the agent. A value found there is a defect of the filter. The server replaces it, logs a `LEAK_BLOCKED` warning without the value and counts it. A test expects 0.

The agent can still check sensitive values without seeing them. `api_assert` and `expect` run on the server, on the unfiltered response in memory:

- `exists` / `not-exists` (for example `/access_token` exists);
- `matches` (a named format: `jwt`, `uuid`, `email`, `date-time`, or a regular expression from the agent);
- `jwt-claim` (for example `exp` is in the future, `scope` contains `orders`);
- `equals-credential` (for example the echoed token is the token of `approver`);
- `length` comparisons.

For a sensitive field, the result tells only `passed` or `failed` and the check. The actual value is never in the result or the event.

## 6.7 Captures of sensitive values

`api_capture` saves a value from the last response into a run variable. If the value is sensitive (by the rules of §6.6), it becomes a **sealed variable**:

- the vault keeps the value, and registers it for scrubbing for the life of the run;
- the agent sees `{ "name": "loginToken", "sealed": true }` and can use `{ "var": "loginToken" }` in a later request, or as an auth (`auth: { "var": "loginToken", "apply": "bearer" }`);
- a browser step cannot type a sealed variable into a page;
- the run variable list shows the name and `sealed`, never the value.

This allows a test of a login endpoint, followed by requests with the token it returned. The token never reaches the agent.

## 6.8 Leak channels and their controls

| Channel | Control |
|---|---|
| Response headers (`Set-Cookie`, token headers) | Header allow-list (§6.6, 1). |
| Token in a JSON response (login, token endpoint, an echo endpoint) | Schema and name rules, token endpoint rule, registered values (§6.6, 2–3). |
| Token in a URL (`Location`, links, a redirect with `#access_token=`) | `safeUrlForLog()` drops the query and the fragment. The redirect follower does not return intermediate URLs. |
| Token in an error text (client errors, an API error that quotes the request) | `cleanError()` redacts. Registered values are scrubbed. |
| A page that shows a token (a developer console, an API explorer) | The final check in `toCallResult()` scrubs registered values from snapshots too. Gap in the current code (§2). |
| The API window (console and sign-in tabs) | The internal session is closed to agent tools (§6.4). |
| The API console data in the UI API | The console shows the same redacted evidence as the timeline. Credentials are masked (§8.3). |
| A password field the human typed into | Test that `browser_snapshot` does not show password field values. Mask them if it does. |
| `browser_capture` of a token on a page | A captured value that `redact()` changes or that is a registered value becomes sealed (§6.7). |
| Events, reports, evidence, `test_run_read`, the UI API | Redacted at write time. A test searches every file in the run folder for the canary values. |
| Server logs | The logger redacts and scrubs. |
| Knowledge evidence and proposals | They contain event references and redacted text only (KD9). |
| Scenario files | `{ "secret" }`, `{ "credential" }` and sealed variables are stored by name. The validator refuses literal credentials (existing `LITERAL_SECRET`). |

## 6.9 What stays outside the boundary

- A value the user gives in the chat is known to the LLM already. The server still records it redacted when it is in a sensitive field.
- The server cannot recognize a secret with no name, schema mark or known format in a free text field (the limit of `docs/security.md`). The vault values are the exception. Use test accounts.
- The human can see everything in the visible window and in the local UI. Do not record the screen while the human signs in.

# 7. MCP tools

All new tools are in the optional toolset `api`. The core list does not change. `tools_enable { toolsets: ["api"] }` lists them.

| Tool | Kind | Purpose |
|---|---|---|
| `api_spec_discover` | lifecycle | Loads the specs from a Swagger UI page (its raw OpenAPI links) or from a raw link (§4.1). Returns the specs found: ID, title, version, operation count, base URL, warnings. |
| `api_spec_load` | lifecycle | Loads a spec file that the user names, from the working folder. |
| `api_specs` | lifecycle | The specs in the store: ID, latest version, source URL, the revision this run uses. |
| `api_operations` | observation (no run needed) | A page of operation rows with filters (§4.3). |
| `api_operation` | observation (no run needed) | One operation in compact form, with the auths that satisfy its security. |
| `api_schema` | observation (no run needed) | One named schema. |
| `api_auth_status` | observation | The run's auths: state (`missing`, `acquiring`, `valid`, `expired`, `failed`), expiry, allowed claims. No values. |
| `api_auth_request` | lifecycle | Asks the human to authenticate one auth (§6.4). For an unknown name, it asks the human to create the auth, with the given role. Returns when the auth is valid or the wait time ends. |
| `api_request` | by method | Sends one request (§5). Optional `expect` checks are recorded as assertions. |
| `api_assert` | observation | Checks the last response of an operation again, or a new check on it (§6.6). No new request. |
| `api_capture` | observation | Saves a value from a response into a run variable; sealed if sensitive (§6.7). |

`api_request` arguments:

```ts
{
  run: RunId,
  auth?: AuthName | "none" | { var: string, apply: "bearer" | "header" | "query" },
  spec?: SpecId, operationId?: string,          // or:
  method?: HttpMethod, path?: string,           // a template, e.g. /orders/{id}
  server?: string,                              // a server URL from the spec, default the first allowed one
  pathParams?: Record<string, ValueOrLiteral>,
  query?: Record<string, ValueOrLiteral | ValueOrLiteral[]>,
  headers?: Record<string, ValueOrLiteral>,     // no credential headers without authProbe
  body?: JsonWithValues,                        // values may be { var }, { param }, { generate }, { secret }, { credential }
  bodyType?: "json" | "form" | "multipart" | "text",
  inputs?: Record<JsonPointer, InputKind>,      // replay annotation, as for browser_fill
  authProbe?: boolean,
  select?: string[],
  expect?: Check[],                             // e.g. [{ check: "status", expected: 201 }, { check: "schema" }]
  case?: CaseId
}
```

The result of `api_request` is the compact form of §5.5. Each tool description is short. Details go in the skill (§13).

The replay toolset gets `api_request`, `api_assert` and `api_capture` for the invoker (§12).

# 8. Run model, events and UI

## 8.1 Run record

- `run.json` gets `apiAuths: [{ name, role, way, origin, state, subject?, check?, acquiredAt?, expiresAt? }]`, like `sessions`. No values.
- `run.json` gets `specs: [{ id, version, sha256, sourceUrl }]` for each spec the run used.
- `BlockReason` gets `AUTH_REQUIRED`. `blockedHint()`: "Call api_auth_request for this auth, or record a checkpoint for the human. Do not retry with another auth."

## 8.2 Events

- API steps use the existing types: `action` (mutation request), `observation` (`GET` request), `assertion` (each `expect` and `api_assert`), `capture`.
- `data.http`: `{ specId, operationId, method, pathTemplate, path (safe), status, ms, auth, requestBytes, responseBytes, schema, undocumented }`.
- `data.intent`: the redacted request structure for replay, with input kinds, as for browser actions.
- New event types: `auth.requested`, `auth.acquired`, `auth.expired`, `auth.failed`, `auth.forgotten`.
- Evidence: `api/<seq>-<operationId|method>.json`, with the request and the response as the console shows them (§8.3): all headers and bodies, credentials masked. The tool result to the agent stays shorter (allow-listed headers, §6.6). It is served as `text/plain`, as other `.json` artifacts are.

## 8.3 UI

- **Timeline.** An API event shows method, path template, status (colored by class), time and auth: `POST /orders → 201 · 84 ms · approver`. A click opens the evidence: the request and the response, redacted, with a JSON view. Case groups, folding and following work as now.
- **API console.** A page of the local server (`/runs/<id>/api`), opened as the first tab of the API window (§6.4) when the run first uses the `api` toolset. It is also reachable from the run page. It has:
  - **Run state and controls:** **Pause**, **Resume**, **Step**, **Stop**, the same component as the run page (§5.6).
  - **Authenticate panel:** one row per auth for the run's API origins: name, role, way, state, expiry, subject, check result (`200 · approver01`). Buttons: **Authenticate** (runs the way, §6.4), **Test** (sends the check request again), **Edit**, **Forget** (deletes the value from the vault, keeps the definition). **Add auth** opens the form with the five ways (§6.3) and the learned OAuth fields. **Paste token** is a password field that is sent once and cleared.
  - **Live request list:** every API request of the run in order, from the agent, from the human (marked "human") and from auth checks. A row shows the time, method, URL, status (colored by class), duration, size, auth and case. A click opens the full request and response: the URL with its query, all headers, the body as formatted JSON or text, the redirect chain with each status, and the timing (start, duration). It updates live over the existing event stream.
  - **What is masked:** the console shows every value that is not a credential. A credential is shown masked with its source, for example `Authorization: Bearer •••• (approver, valid until 10:42)` or `Set-Cookie: session=••••`. Masked are: credential headers, header names with `token`, `key`, `secret`, `auth`, `session`, `cookie` or `csrf`, sensitive body fields (§6.6, 2), and registered values everywhere. The reason: the agent can read the local UI API, so a value shown there in clear can reach the LLM. The human sees a token only in the sign-in tab or in Swagger UI, which agent tools cannot reach.
- **Auth panel** in the run page, near the sessions: the same Authenticate panel as in the console.
- **Banner** in the run page and in the console when a run waits for an API sign-in, as for a paused run.
- **Run header.** The facts line names the specs in use (`orders 1.4.2`).
- **New page `API`** (`/api-specs`): the specs in the store, with source URL, revisions (version, date, "changed without a version change" marks), operation count and load problems. **Refresh** reads a spec again. **Add** takes a Swagger or spec URL, the same as `api_spec_discover`. There is nothing to configure. Coverage per spec in the latest runs is a later step (§16, phase 5).
- The UI routes for auth definitions, paste and sign-in accept JSON only and check the Origin, like the other mutations (`docs/security.md`). The loopback callback route `/auth/callback` accepts `GET` with a valid `state` only.

# 9. Strategies for API testing

The strategies stay the same. The skill tells how each one works on an API. The spec gives the agent the parts that a UI shows on the screen: fields, types, limits, states and errors.

| Strategy | On an API |
|---|---|
| Happy path | The documented flow with valid values. Required fields, documented examples, the success status and schema. |
| Negative | Missing required fields, wrong types, values outside an enum, malformed JSON, a wrong `Content-Type`, unknown fields, a wrong method. Expect the documented 4xx and the error format. |
| Boundary | `minLength`/`maxLength`, `minimum`/`maximum`, `exclusive*`, `maxItems`, `pattern`, date limits, page sizes. The server computes the edge values from the schema (§16, phase 4). |
| Combinatorial | Optional parameters and filters in pairs. Content negotiation. |
| Permissions | A matrix of auth × operation × resource, from the spec's `security` and the approved rules. No auth, a wrong token (`authProbe`), another role, another user's resource (object-level authorization). Only for the auths of test identities. |
| Multi-user | Two or more auths in one case. For example, the requester creates and the approver approves, and each sees what it may see. |
| Regression | Operations that the change touches. The spec diff between two revisions (a later step) names changed operations. |
| Risk-based | Mutating and destructive operations, auth-relevant operations, operations with money or state changes first. |
| Exploratory | A charter based on the spec: a tag or a group of operations. Look for undocumented status codes, schema violations, inconsistent error formats, pagination and sorting behavior, idempotency of `PUT`/`DELETE`, concurrency on the same resource. Time-boxed. Stop conditions as today. |
| Functional (contract) | New file `api-contract.md`: each response matches its documented schema, status, headers and content type. The UI equivalent is `functional-ui.md`. |

Hybrid cases are normal: data set up through the API and verified in the UI, or an action in the UI and the stored state verified through the API. Captured variables are shared between the two.

# 10. Oracles and reporting

## 10.1 Oracles

Three sources tell the expected behavior:

1. the task and its acceptance criteria;
2. approved knowledge rules (plan 003);
3. the OpenAPI spec.

The spec is a contract that can be wrong. The plan says whether the spec is authoritative for the run. When it is, a difference is a **contract deviation**: a defect against the spec, with the spec ID, version and the JSON pointer. When it is not, a difference is an **inconsistency** for review, as for two UI components that differ without a rule. A difference between the spec and an approved rule is a knowledge finding, not a test result.

## 10.2 Report

The report is the same document. These parts are added:

- **Steps to reproduce** for an API step: `POST /orders` with the body in a code block, redacted. A `curl` line for each request, with placeholders for credentials: `-H "Authorization: Bearer $APPROVER_TOKEN"`. Never a value.
- **Expected and actual** for an API assertion: the check, the expected value and the actual value. For a sensitive field: only "present / absent / does not match".
- **API coverage** section: the operations used per spec, the status codes seen compared with the documented ones, the undocumented status codes, and the schema violations. Operations of the spec that the run did not use are counted, not listed, unless they are fewer than 20.
- **Auths** used per case, as the sessions and roles of browser cases.

# 11. Knowledge base

The extraction, the review and the governance of plan 003 stay the same. Changes:

- `RuleKind` gets `api-standard`, with the folder `applications/<app>/api-standards/` (errors, pagination, naming, status codes, versioning, idempotency).
- Business rules stay the same. A business rule is an oracle for the UI and for the API. A rule that only one channel checks is fine. A difference between the channels for the same rule is a finding.
- The glossary maps API field names to approved concepts, as it maps UI labels.
- Knowledge evidence for an API step refers to the event and the redacted evidence file. A proposal never contains response bodies with test data or credentials (KD9).
- The spec itself is not copied into the knowledge base. A rule can refer to an operation by `spec` and `operationId`.

# 12. Replay

New scenario step operations, added to the discriminated union. Old revisions stay valid (§18 D-A2):

```ts
step("api_request", { auth: AuthRef, spec?, operationId?, method?, path?, pathParams?, query?, headers?, body?, bodyType?, authProbe? }),
step("api_assert", { check, path?, expected? }),
step("api_capture", { name, path, type, sealed? }),
```

- `roles` get an optional `auth` (an auth name) beside `profileId`. A role can have a browser profile, an auth or both.
- `environment.apis`: the base URLs per spec, with the spec ID, `info.version` and hash recorded in the run. The preflight checks the base URLs against `allowedDomains` and checks that the auths exist.
- **Changed API version.** The preflight loads the current spec from its raw link. When `info.version` (or the hash, §4.2) differs from the recorded one, the preflight shows a warning: "API orders changed from 1.4.2 to 1.5.0. The replay can fail." It also lists the operations of the scenario that were changed or removed (spec diff, §16 phase 5). It is a warning, not a failure. The human decides to start the replay or not, and it is the human's responsibility to know that the replay can fail. The report and the replay result name both versions.
- An auth that needs a human becomes a checkpoint before the first step that uses it: "Sign in for API auth approver". The replay calls `api_auth_request` and waits as at a checkpoint.
- The recorder builds API steps from `data.intent`. A redacted value becomes a `{ "secret" }` parameter gap, as for password fields today.
- Repairs: an API step has no target to repair. A failed API step is a failure, not a repair candidate.

# 13. Skill and instructions

- `SERVER_INSTRUCTIONS` gets one line: "API tests: tools_enable api. Use auths by name. Credentials are never returned; check them with api_assert."
- `SKILL.md` (version 1.4.0): API testing in the workflow. Read the spec in parts. Verify the identity of each auth (`api_auth_status`) before role-sensitive steps. One request per call. A tool `OK` is not proof: check the status and the body.
- New references: `references/api/workflow.md` (specs, auths, requests, captures, recording for replay), `references/api/credentials.md` (what the agent may and may not do with credentials), `references/strategies/api-contract.md`. Each existing strategy file gets a short "On an API" paragraph from §9.
- `references/templates/plan.md` and `report.md` get the API fields: specs, authority of the spec, auths, coverage.

# 14. Configuration summary

```json
{
  "api": {
    "specRetention": 20,
    "maxRedirects": 3,
    "tokenUrls": ["https://idp.test.example/oauth2/"],
    "maxResponseBytes": 5242880,
    "maxRequestsPerMinute": 120,
    "returnHeaders": [],
    "sensitiveFields": [],
    "silentSignInMs": 5000,
    "signInTimeoutMs": 600000,
    "tls": { "caFile": null, "insecureHosts": [] }
  },
  "timeouts": { "apiRequestMs": 30000 },
  "secretEnv": ["ORDERS_PASSWORD", "ORDERS_API_KEY", "ORDERS_SVC_SECRET"],
  "mcp": { "toolsets": ["api"] }
}
```

`replay.secretEnv` stays accepted as an alias of `secretEnv`. Specs (§4.1) and auths (§6.2) are not configured. The configuration keeps what must be approved in advance: `policy.allowedDomains` (as for browser testing), `api.tokenUrls` for token requests, and `secretEnv`, because environment variables are fixed when the server starts.

# 15. Security tests

`docs/security.md` gets an "API" table, like the "Replay" table. The end-to-end tests are in `tests/integration/api-security-e2e.test.ts`. They use a hostile API fixture server and a fake identity provider in the test process.

**Canary test.** The fixture puts unique canary values in every position: `Set-Cookie`, a custom token header, the `Location` query and fragment, a token endpoint body, nested JSON fields with and without sensitive names, an echo endpoint, an error text, a 3xx chain, a page that shows the token, and console output during sign-in. The test runs a full run through the real MCP transport, with all API tools and the relevant browser tools. Then it checks:

- no tool result text contains a canary, in any form (plain, base64, URL-encoded);
- no file in the run folder, the report, `api-auths.json` or the server log contains a canary;
- no answer of the UI API that the API console uses contains a canary, and the console shows each credential masked;
- `LEAK_BLOCKED` stayed at 0, so the structured filters caught all canaries before the final check;
- the assertions on the sensitive fields gave the correct pass/fail results.

Other tests:

- Policy: a request or a redirect to a domain that is not allowed is `BLOCKED`, also for the Swagger page, the raw link and a remote `$ref`. A token request outside `policy.allowedDomains` and `api.tokenUrls` is refused. Production mutations and destructive operations are refused.
- Gate: a mutation before plan approval, while paused, and during reconcile is `BLOCKED`. A `GET` is an observation.
- API window: the agent's browser tools refuse an `auth-` session, also the console tab. A callback with a wrong or used `state` is refused.
- Auth store: a definition with a field that `redact()` changes is refused. The `env` way accepts only names from `secretEnv`.
- Agent values: a password the agent sends is `[REDACTED]` in the event, the evidence and the replay draft, and it is scrubbed from the echo.
- Config: a credential value in the config file stops the server with a clear error.
- Spec: a remote `$ref` to a host that is not allowed is refused. A cyclic `$ref` does not loop. A description with instructions is returned as text.

# 16. Implementation phases

1. **Foundation.** Run control for API steps (§5.6). Spec discovery from Swagger, the loader with the 2.0 conversion, the spec store with revisions, the index and compact views. The HTTP client with the policy. `execute()` with an API channel. `api_spec_discover`, `api_spec_load`, `api_specs`, `api_operations`, `api_operation`, `api_schema`, `api_request` without auth. Events, evidence, timeline rows. The final scrub in `toCallResult()`.
2. **Credential boundary.** Vault, auth store, egress filter, the `env` and `paste` ways. Sensitive agent values. `api_assert` and `api_capture` with sealed variables. The canary test. The security documentation.
3. **Human sign-in and the API console.** The API window and its lock. The console with controls, the Authenticate panel and the live request list. The `app-sign-in`, `spec-oauth` (intercept and loopback) and `swagger` ways, learned OAuth fields and the check request. `api_auth_request`, `api_auth_status`, `AUTH_REQUIRED` and the banner.
4. **Strategies, reporting and knowledge.** Skill references and version 1.4.0. Steps to reproduce with `curl`, the coverage section, contract deviations. `api-standard` rules. Server-computed boundary values from schemas for the agent to choose from (no automatic execution).
5. **Replay and UI completion.** API scenario steps, recorder, preflight, auth checkpoints. The `API` page and coverage per spec. Spec diff for regression.

Each phase ends with a working server, passing tests and updated documentation.

# 17. Acceptance criteria

- With a spec from Swagger, the agent finds an operation, reads it in compact form and sends a valid request in a run. Each step is one tool call. Each step appears in the timeline in order with the browser steps.
- A `POST` before plan approval, while paused or during reconcile is `BLOCKED` without a request. A `GET` is allowed where an observation is allowed.
- Pause, stop, step mode, instructions and reconcile work for API steps exactly as for browser steps (§5.6). A pause lets a sent request finish and then blocks the next one. Step mode allows one request per permit. The human can pause and stop from the API console tab.
- A request that was in flight at a server restart is `UNCERTAIN` after the restart. A human request during a pause is recorded as an intervention and requires a reconcile before the next agent mutation.
- A request or a redirect outside `allowedDomains` is `BLOCKED`. A production mutation is refused.
- Without any auth configuration, the human creates an auth in the API console with each of the five ways, and the check request shows the subject. When the Swagger UI sign-in is broken, `app-sign-in` and `spec-oauth` still work. A second run uses the saved definition with one click.
- The human sees every request of the run in the console, with URL, headers, bodies, status and duration. Credentials are masked there.
- The human signs in for an OAuth auth in the API window. The agent then makes requests with that auth. No tool result, event, report, evidence file or log contains the token, the refresh token, the authorization code, the password or a cookie value. The canary test proves this.
- The agent tests a login endpoint with a wrong password and with the real password from `secretEnv`. It checks that the response has a JWT with the right claims, and uses that token in the next request. It never sees the token or the real password.
- A token that expires is refreshed without a human when possible. Otherwise the run waits for the human, and the agent gets `AUTH_REQUIRED`.
- The report shows API steps to reproduce with credential placeholders, expected and actual values, and API coverage.
- A finished run with API steps can be recorded as a scenario and replayed. An auth that needs a human becomes a checkpoint.
- An approved business rule is used as an oracle for both UI and API cases. An `api-standard` rule can be proposed and reviewed as in plan 003.
- The core MCP tool list is unchanged unless `api` is enabled.

# 18. Open decisions

| ID | Question | Proposal |
|---|---|---|
| D-A1 | Schema validation library | **Decided:** `ajv` with `ajv-formats` (JSON Schema 2020-12 for OpenAPI 3.1; a small conversion for 3.0 `nullable`). Record in D7. No OpenAPI parser library: the `yaml` library and an own `$ref` resolver are enough, and they keep the supply chain small. |
| D-A2 | Scenario schema version | **Decided:** keep version 1 and add the API operations. An older server refuses an unknown `op` with `UNKNOWN_OP`, which is safe. When the API version changed since recording, the preflight warns the human, and the human is responsible for starting the replay (§12). |
| D-A3 | Keep tokens across a server restart | **Decided:** no. After a restart, the human authenticates again. This is often silent with the profile's identity provider cookies. Encrypted storage with an OS key store can come later if needed. |
| D-A4 | Response size limit with `APIRequestContext` | Check `Content-Length` before the body is read. Use `fetch` with a stream reader only if a test shows memory problems. |
| D-A5 | Self-signed TLS in test environments | **Decided:** `tls.caFile` first. `tls.insecureHosts` only for named hosts, with a warning in the run header. |
| D-A6 | Swagger 2.0 | Supported, because Swagger UI often serves 2.0. The server converts it to 3.0 when it loads it: own code for the common parts (`host`, `basePath`, `schemes`, `definitions`, `parameters` with `in: body` and `formData`, `securityDefinitions`), or the `swagger2openapi` library. **Decided:** choose after a test with real 2.0 specs. |
| D-A10 | Spec source | **Decided:** not configured. Specs are loaded at run time from the raw OpenAPI link that Swagger UI shows (§4.1) and kept in a local store with revisions by `info.version` and a hash guard (§4.2). |
| D-A11 | Auths | **Decided:** not configured. The human creates them at run time in the API console with one of five ways, and the server saves the definitions without values (§6.2, §6.3). URLs follow the browser rule: only `policy.allowedDomains`, and `api.tokenUrls` for token requests (§5.3). |
| D-A7 | Server-side generation of boundary and negative inputs | **Decided:** the server suggests values from the schema. The agent chooses and sends each one in its own call. No server loop sends requests. |
| D-A8 | Mixed browser and API cases in one scenario | **Decided:** yes. Roles can have a profile and an auth. |
| D-A9 | Name of the shared secret list | Proposal, not final: `secretEnv` at the top level, with `replay.secretEnv` as an alias. |
