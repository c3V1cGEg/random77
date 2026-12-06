# Configuration

The application reads one JSON file:

1. the path after `--config`, or
2. the path in the `BROWSER_TESTING_CONFIG` environment variable, or
3. `browser-testing.config.json` in the current directory. If that file does not exist, the defaults below apply.

Relative paths in the file are resolved against the folder that contains the file. Without a file, they are resolved against the current directory. Unknown keys and invalid values stop the start with exit code 2 and a list of the problems. The file never holds secrets.

An annotated example is in `resources/templates/browser-testing.config.json`.

## `server`

| Key | Default | Meaning |
|---|---|---|
| `host` | `127.0.0.1` | Loopback address to listen on: `127.0.0.1`, `::1` or `localhost`. Other addresses are refused. |
| `port` | `47821` | Port for the UI, the API and `/mcp`. `0` picks a free port, which then has to be copied into `.mcp.json` at every start. |

## Folders

| Key | Default | Meaning |
|---|---|---|
| `dataDir` | `.browser-testing` | The profile lock files, temporary recordings, and by default the browser profiles. |
| `artifactRoot` | `test-runs` | One folder per run: `plan.md`, `run.json`, `steps.jsonl`, `screenshots/`, `logs/`, `traces/`, `videos/`, `report.md`. |

Both should be excluded from version control.

## `browser`

| Key | Default | Meaning |
|---|---|---|
| `channel` | `chrome` | The installed Google Chrome. No browser is downloaded. |
| `executablePath` | — | Another Chromium binary instead of Chrome (development and CI). |
| `headless` | `false` | Sessions are visible windows. `true` only for automated checks. |
| `slowMo` | `0` | Delay in ms between Playwright steps, to make a run easier to follow. Maximum 5000. |
| `maxSessions` | `4` | Sessions open at the same time (1 to 16). |
| `profilesRoot` | `<dataDir>/profiles` | Folder for the persistent Chrome profiles. |
| `autoFocusOnSwitch` | `false` | `browser_switch` also asks to bring the window to the front. |
| `nativeWindowFocus` | `true` | Use the Windows or macOS adapter in `browser_focus`. See `docs/window-focus.md`. |

## `profiles`

A list of persistent Chrome profiles. Default: one profile `default`.

| Key | Meaning |
|---|---|
| `id` | Lowercase letters, digits, `-` or `_`, at most 32 characters. Used in `browser_open`. |
| `role` | Shown in the UI and in reports, for example `Approver`. |
| `dir` | Profile folder. Default `<profilesRoot>/<id>`. Never point it at the user's own Chrome profile. |
| `reopenAfterRestart` | Lets the server reopen this profile's sessions when an interrupted run is attached after a restart. |

The human signs in once per profile; the profile keeps the sign-in between runs. A profile is used by one session at a time, also across two instances of the application.

## `policy`

| Key | Default | Meaning |
|---|---|---|
| `allowedDomains` | `localhost`, `127.0.0.1` | Hosts the agent may open. `*.example.com` covers subdomains; `host:port` limits to a port. State-changing tools are refused on pages outside this list, including pages reached by a redirect. Only the agent is restricted: the human can still sign in on an identity provider outside the list. |
| `productionDomains` | none | Hosts that are read-only for the agent. |
| `allowProductionMutations` | `false` | Allows state changes on production hosts. Destructive actions stay refused there. |
| `destructiveNamePatterns` | `delete`, `remove`, `purge`, `destroy` | Regular expressions for button and link names that count as destructive. |
| `uploadDir` | `test-data/uploads` | The only folder `browser_upload_file` reads from. |
| `downloadDir` | — | When set, the browser accepts downloads. There is no download tool yet. |

## `timeouts`

| Key | Default | Meaning |
|---|---|---|
| `actionMs` | `10000` | Playwright timeout of one action (click, fill, wait). |
| `navigationMs` | `30000` | Navigation and browser start. |
| `operationMs` | `60000` | Longest a tool call may take before the caller gets `UNCERTAIN`. After this plus a grace period, a stuck session is closed. Also the bound for waiting at shutdown. |
| `waitForResumeMaxMs` | `25000` | Longest single wait of `test_run_wait_for_resume`. The agent calls it again while the run stays paused. |
| `attachmentLeaseMs` | `300000` | How long a run stays held by an agent that stopped responding before another agent may take it over. |
| `apiRequestMs` | `30000` | One API request, including its redirects. |
| `humanWaitMs` | `86400000` | How long a replay waits for the human (a paused replay, a reconciliation after an uncertain operation) before it ends with the remaining cases not run. |

## `secretEnv`

Names of environment variables the server may read for `{ "secret": "NAME" }` values (replays and API requests) and for API auths of the `env` way. The value is read when it is used, and scrubbed from events, reports and logs. It is never written to a scenario, a run or an auth definition. Environment variables are fixed when the server starts, so this list is configuration.

A configuration file names secrets; it never holds them. The server refuses to start when a configuration value looks like a credential (a token, a key, `password=…`).

## `api`

API testing from OpenAPI specs. Specs and auths are not configured: specs are found at run time from the Swagger page, and the human creates auths in the API console. Every URL the server uses must match `policy.allowedDomains`, as for browser testing.

| Key | Default | Meaning |
|---|---|---|
| `specRetention` | `20` | Revisions kept per spec in the local spec store. Revisions that a run uses are always kept. |
| `tokenUrls` | none | URL prefixes the server may send token requests to (OpenID discovery, code exchange, refresh, client credentials) when the identity provider is not in `policy.allowedDomains`. Example: `https://idp.test.example/oauth2/`. Not used for API requests. |
| `maxRedirects` | `3` | Redirects followed per request. Each target is checked against the policy. |
| `maxResponseBytes` | `5242880` | Largest response body read. |
| `maxRequestsPerMinute` | `120` | Requests per run and minute. |
| `returnHeaders` | none | Response headers returned to the agent in addition to the built-in allow-list. |
| `sensitiveFields` | none | Body field names treated as sensitive in addition to the built-in names. |
| `silentSignInMs` | `5000` | A sign-in that completes in this time asks no human. |
| `signInTimeoutMs` | `600000` | Longest wait for a human sign-in. |
| `tls.caFile` | — | A CA certificate (PEM) trusted for API requests in test environments. It is added to the trusted CAs of the server process once, when the first API request is sent. |
| `tls.insecureHosts` | none | Hosts whose certificates are not checked. Named hosts only. |

## `replay`

| Key | Default | Meaning |
|---|---|---|
| `secretEnv` | none | Alias of the top-level `secretEnv`. Both lists are merged. |
| `emailDomain` | `example.test` | Domain of generated email addresses. Use a reserved test domain or one the application under test accepts. |

## `mcp`

| Key | Default | Meaning |
|---|---|---|
| `toolsets` | `[]` | Optional tool groups that every agent sees from the start: `replay`, `diagnostics`, `input`, `windows`, `skill`, `knowledge`, `api`, or `"all"`. With the default, an agent sees only the core tools and enables a group with `tools_enable` when it needs it. Use `"all"` for a client that does not reload its tool list on `notifications/tools/list_changed`. |

## `knowledge`

The user's clone of the team's knowledge repository (`docs/knowledge-base.md`). Without `repoPath`, the knowledge features report `unavailable`.

| Key | Default | Meaning |
|---|---|---|
| `repoPath` | none | Path of the clone. A relative path resolves against the configuration file's folder. The server never creates, clones or initializes it. |
| `remote` | `origin` | The remote that holds the approved knowledge. |
| `defaultBranch` | detected | The protected default branch. Without a value, the server reads `<remote>/HEAD`, then uses `main`. |
| `application` | none | The application ID: the folder under `applications/`. Without it, the agent gives the application to each search. |

## `snapshot`

| Key | Default | Meaning |
|---|---|---|
| `maxChars` | `6000` | Default size limit of `browser_snapshot`. The agent can ask for up to 50 000. |

## `evidence`

| Key | Default | Meaning |
|---|---|---|
| `traces` | `false` | Playwright traces per session, saved in the run folder. Contain page snapshots and network data; see "Traces and video" in `docs/decisions.md`. |
| `video` | `false` | A video per page. Needs `npx playwright install ffmpeg`. |
| `maxLogEntries` | `50` | Console messages and network errors kept per page. |

## Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `BROWSER_TESTING_CONFIG` | the application | Configuration file, when `--config` is not given. |
| `BT_CHROME_EXECUTABLE`, `BT_TEST_HEADLESS` | the test suite | Browser binary and headless mode for tests. |
