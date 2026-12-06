# API testing decisions

These decisions settle the open points of plan 004 (§18). Later API tasks refer to them as D-A1 to D-A11. Phase 1 decisions are in `docs/decisions.md`, replay decisions in `docs/replay-decisions.md`.

## D-A1 — Schema validation library

`ajv` with `ajv-formats`: JSON Schema 2020-12 for OpenAPI 3.1, and a small conversion for the 3.0 `nullable`. There is no OpenAPI parser library: the `yaml` library and an own `$ref` resolver are enough and keep the supply chain small. Code: `src/server/api/spec/validate.ts`, `src/server/api/spec/loader.ts`.

## D-A2 — Scenario schema version

The scenario schema stays at version 1, and the API operations are added to it. An older server refuses an unknown `op` with `UNKNOWN_OP`, which is safe. When the API version changed since recording, the preflight warns the human, and the human decides to start the replay. The API steps in scenarios come with a later phase.

## D-A3 — No tokens across a server restart

Credential values are in server memory only (`src/server/api/auth/vault.ts`). After a restart each auth is `missing` until the human authenticates again; this is often silent with the identity provider cookies of the profile. `env` auths are acquired again when first used. Encrypted storage with an OS key store can come later if needed.

## D-A4 — Response size limit

The client checks `Content-Length` before it reads the body and stops at `api.maxResponseBytes`. A larger body is marked `truncated`. A switch to `fetch` with a stream reader is made only if a test shows memory problems.

## D-A5 — Self-signed TLS in test environments

TLS errors are failures. `api.tls.caFile` adds a trusted CA first. `api.tls.insecureHosts` turns off the certificate check for named hosts only. The warning in the run header is not built yet.

## D-A6 — Swagger 2.0

Supported, because Swagger UI often serves 2.0. The server converts it to OpenAPI 3.0 when it loads it, with own code for the common parts (`host`, `basePath`, `schemes`, `definitions`, `parameters` with `in: body` and `formData`, `securityDefinitions`): `src/server/api/spec/swagger2.ts`. The original document is kept in the store.

## D-A7 — Boundary and negative inputs

The server suggests values from the schema. The agent chooses and sends each one in its own call. No server loop sends requests. (Later phase.)

## D-A8 — Mixed browser and API cases

One run and one scenario can have browser and API steps. A role can have a profile and an auth.

## D-A9 — Shared secret list

`secretEnv` at the top level of the configuration, with `replay.secretEnv` as an alias. Both lists are merged. The `env` way of auths, `{secret}` values of the agent and replay secrets read only variables named there.

## D-A10 — Spec source

Specs are not configured. They are loaded at run time from the raw OpenAPI link that Swagger UI shows, or from a URL or file that the human gives, and kept in a local store with revisions by `info.version` and a content hash guard (`src/server/api/spec/store.ts`).

## D-A11 — Auths

Auths are not configured. The human creates them at run time with one of five ways (`app-sign-in`, `spec-oauth`, `swagger`, `paste`, `env`), and the server saves the definitions without values in `<dataDir>/api-auths.json` (`src/server/api/auth/store.ts`). URLs follow the browser rule: only `policy.allowedDomains`, and `api.tokenUrls` for token requests. The `env` and `paste` ways work now; the human sign-in ways come with the API console.
