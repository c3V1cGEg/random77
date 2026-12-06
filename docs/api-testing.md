# API testing

The server can test REST APIs from their OpenAPI specs, in the same runs as browser tests (plan 004). The agent reads the spec, sends requests and checks the responses through MCP tools. The server sends every request, applies the run gate and the policy, puts in the credentials and filters what comes back. Security rules: `docs/security.md`, section "API". Decisions: `docs/api-decisions.md`.

## Tools

The tools are in the `api` toolset. The agent enables it with `tools_enable` when a run tests an API.

| Tool | What it does |
|---|---|
| `api_spec_discover` | Finds the raw OpenAPI link on a Swagger UI page (the link under the title, or each entry of the definition selector) and loads the spec. |
| `api_spec_load` | Loads a spec from a URL or from a file under the base folder. Swagger 2.0 is converted to OpenAPI 3.0. |
| `api_specs` | The specs in the store, with their revisions. |
| `api_operations` | Operations of a spec, a page at a time, with a filter by tag, method or text. |
| `api_operation` | One operation, with `$ref` expanded to a small depth. With `inputs`, also suggested values. |
| `api_schema` | One named schema. |
| `api_spec_diff` | Operations added, removed and changed between two revisions of a spec, with a pointer line per change and a `breaking` mark. |
| `api_request` | Sends a request for an operation or a path, with an auth, values and `expect` checks. Returns a compact, filtered response. |
| `api_assert` | Runs checks on the last response of an operation, kept on the server until the run ends. |
| `api_capture` | Takes a value from a kept response by body path or header. A sensitive value is sealed: the agent gets its name only. |
| `api_auth_status` | The run's auths: state, expiry, scope and allowed claims. Never a value. |

## Specs

Specs are not configured. The agent finds them at run time from the Swagger page or the raw link that the human gives. The store (`<dataDir>/api-specs`) keeps revisions by `info.version` and content hash. A changed document without a version change is marked. A run uses the revision it first used (it is pinned in `run.json`), and revisions that runs use are kept (`api.specRetention`).

Spec text is data. A description with instructions is returned as text and never acted on. A remote `$ref` is read only from an allowed host; a local file `$ref` is refused in a spec read over HTTP.

## Requests

- **Gate.** `GET` and `HEAD` are observations. Other methods are mutations and follow the run's plan approval, pause, step and stop like browser actions. A mutation that timed out after it was sent is `UNCERTAIN`: check the state with `GET` requests and record a reconcile event.
- **Policy.** Each URL and each redirect hop must be in `policy.allowedDomains`. Production and destructive rules are the same as for the browser. Limits: `api.maxRedirects`, `api.maxResponseBytes`, `api.maxRequestsPerMinute`, `timeouts.apiRequestMs`.
- **Response.** The agent gets the status, allow-listed headers, credential header names only, and a body that is summarized or selected by `select`. Each request is recorded as an action event with the intent, and each `expect` check as an assertion event. The evidence file under `api/` in the run folder holds the request and the response after the same filter.

## Checks

`expect` in `api_request`, and `api_assert` later, run checks on the server: `status`, `schema`, `header`, `exists`, `not-exists`, `equals`, `contains`, `matches`, `length`, `time`, `jwt-claim` and `equals-credential`. A check on a sensitive field gives pass or fail without the value. `equals-credential` compares a field or header with an auth's value. `jwt-claim` compares a claim of a JWT; times can be compared with `now`, and only the allowed claims and times are shown.

## Suggested inputs

`api_operation` with `inputs: true` adds suggested values for each parameter and body field (`query:limit`, `path:id`, `body/lines/0/sku`) and for the whole body (D-A7). Each value has a `kind` (`valid`, `boundary` or `invalid`) and a `note`, for example `maximum 100` or `required field qty missing`. They come from the schema: length and number limits, exclusive limits, `multipleOf`, enums, item counts, `uniqueItems`, formats and dates, `nullable` and `readOnly`. A string longer than 64 characters is given as `length` only. The server sends nothing: the agent chooses the values and sends each one in its own `api_request`.

## Values the agent sends

- A literal value. A field marked by the request schema (`format: password`, `writeOnly`, `x-sensitive`) or named as sensitive is `[REDACTED]` in the record and scrubbed from the echo.
- `{ "secret": "NAME" }`: the server reads an environment variable listed in `secretEnv`.
- `{ "credential": "auth" }`: the server puts in that auth's value, for example in a body field.
- `{ "var": "name" }`: a captured variable, also a sealed one.
- `auth` is the name of an auth, or `{ "var": "name", "apply": "bearer" | "header" | "query", "name"?: "…" }` for a captured token.
- `authProbe: true` lets the agent set a credential header itself (for a wrong-token test). No auth is applied then.

## Auths

An auth is a named way to get a credential for one API origin, for example `approver` with the role `approver`. Definitions are saved in `<dataDir>/api-auths.json` without values. Values are in server memory only. See `docs/authentication.md`, section "API auths".
