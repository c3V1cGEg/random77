# Tasks — 001 TypeScript MCP Playwright Browser Testing

Source plan: [001 - TypeScript MCP Playwright Browser Testing Implementation Plan.md](./001%20-%20TypeScript%20MCP%20Playwright%20Browser%20Testing%20Implementation%20Plan.md). Section references (§) point to that plan.

## Working rule — mandatory

When implementing these tasks, after finishing **each** task:

1. Mark the task done in this file right away (`- [ ]` → `- [x]`).
2. Commit the task's changes together with this file update in one commit. The commit message describes the change (e.g. `Serialized browser operation scheduler`); it must not contain task IDs (T01, T02, …) or any Claude/AI attribution lines.
3. Push the commit to the repository (`origin`) before starting the next task.
4. Never start Claude Code or another agent (`claude -p`, an agent harness, a script that runs one) to verify a task: each run uses the user's usage budget. A check that needs a real Claude Code client is a manual step for a person (`docs/manual-testing.md`); say what to check and leave it to them.

Do not batch several tasks into one commit, and do not mark a task done until its "Done when" is actually verified (build, type-check and the relevant tests executed — §13).

Order: milestones M0–M5 deliver the single-session end-to-end core workflow and have priority (§1, §13). Multi-session (M6), native window focus (M7) and hardening (M8) follow and must not block M0–M5. Corporate deployment validation (M9) comes last.

---

## M0 — Decisions and project setup (§3, §10, §11 Phase 1)

- [x] **T01** Resolve open plan decisions and record them in `docs/decisions.md`: final result status set (see Review note R1), MCP client authorization mechanism (R2), Node.js LTS + npm versions to pin, artifact root and config file format/location, final run-coordination tool names (§6).
  Done when: decisions file committed; every later task can reference it.
- [x] **T02** Initialize the unified npm project: `package.json` (engines pinned, entry point), committed `package-lock.json`, `.nvmrc`/`engines`, `.gitignore` (profiles, `test-runs/`, `dist/`, `node_modules/`), non-secret `.npmrc` placeholder.
  Done when: `npm ci` succeeds from a clean clone.
- [x] **T03** Strict TypeScript configuration: shared root `tsconfig.json` plus targets for server (Node), UI (DOM) and `src/shared/`. Create the §10 directory skeleton.
  Done when: `npm run typecheck` passes on the skeleton.
- [x] **T04** Install core dependencies at compatible locked versions: `@modelcontextprotocol/sdk`, `playwright` (no automatic browser download — use the installed Chrome channel), `react`, `react-dom`, Vite (build-time), a runtime validation library for contracts, a test runner.
  Done when: lockfile committed, `npm ci` + type-check pass.
- [x] **T05** npm scripts: `dev`, `typecheck`, `build` (server + Vite UI bundle), `test`, `start` (single documented application command), `package`.
  Done when: `npm run build && npm start` launches a stub process that serves a placeholder UI page.
- [x] **T06** Test infrastructure: unit + integration test setup, a local fixture web app (static pages with forms, tables, dialogs, popups, console errors, failing requests) served for integration tests, CI-friendly headed/headless switch for tests only.
  Done when: one sample unit test and one Playwright-against-fixture test run green.

## M1 — Configuration, contracts and security baseline (§7 Layer 3, §8, §6)

- [x] **T07** Configuration module (`src/server/config/`): runtime-validated config for bind host/port, artifact root, allowed domains (incl. redirects/auth domains), allowed profiles + profile directories, max simultaneous sessions, upload/download directories, timeouts, `slowMo`, production/destructive-operation restrictions, auto-focus flag. Fail fast with actionable errors.
  Done when: unit tests cover valid, missing and invalid config.
- [x] **T08** Shared contracts (`src/shared/`): IDs (suite, run, case, step, session, page/tab, dialog, operation, instruction, event), run/case/step statuses, control states (RUNNING, PAUSE_REQUESTED, PAUSED, STOPPED, REPLAN_REQUIRED, …), event types, compact MCP result/error envelopes, HTTP API and SSE payload schemas — all with runtime validation.
  Done when: schemas type-check and round-trip tests pass.
- [x] **T09** Security policy module (`src/server/security/`): URL/domain allow-list check (navigation and redirects), filesystem path confinement for uploads/downloads/artifacts (reject traversal, absolute escapes, symlink escapes), destructive/production operation guard, redaction helpers for logs/reports.
  Done when: unit tests cover allow/deny, traversal and symlink cases, redaction.

## M2 — Execution core and single browser session (§4, §5, §11 Phase 2)

- [x] **T10** Promise-based serialized browser operation scheduler (`src/server/execution/`): strict FIFO, per-operation timeouts, structured errors, graceful shutdown rejecting new work, no assumption that timeout/AbortSignal cancels an in-flight Playwright call.
  Done when: tests prove ordering under concurrent submissions, timeout reporting and shutdown behavior.
- [x] **T11** Run-control gate: run-scoped admission check immediately before invocation (no await between admission and call), Pause → PAUSE_REQUESTED → PAUSED after settlement, Resume, Step (one-operation permit), Stop; blocked operations return PAUSED/STOPPED/REPLAN_REQUIRED without side effects.
  Done when: race tests with queued and in-flight operations pass.
- [x] **T12** `BrowserSessionManager` — single session: `launchPersistentContext()` with `channel: "chrome"`, `headless: false`, dedicated profile dir, optional `slowMo`; primary page tracking; lifecycle states; detection of manually closed window/page; never touches the default Chrome profile.
  Done when: integration test opens Chrome on the fixture app, session survives across operations, manual close is detected.
- [x] **T13** Profile locking: prevent two contexts on the same persistent profile (in-process registry + on-disk lock), release on close/crash; enforce configured allowed profiles.
  Done when: duplicate-open is rejected; lock released after close; stale lock recovery tested.
- [x] **T14** Auth popups and temporary pages: track popups without retargeting the primary page; manual reauthentication support when the session expires.
  Done when: fixture popup test keeps actions on the primary page.
- [x] **T15** Session cleanup and graceful application shutdown: close individual contexts without affecting others, settle in-flight operations, then close all at explicit shutdown.
  Done when: shutdown test leaves no Chrome processes or profile locks.

## M3 — HTTP server, MCP transport and core tools (§2, §6, §8, §11 Phase 3)

- [x] **T16** Embedded HTTP server (`src/server/http/`): loopback-only bind, configurable port, prints actual bound URL; Host/Origin validation; cross-site protection for mutating UI endpoints (no authentication, see D2); serves bundled React assets.
  Done when: non-loopback Host/Origin and missing-secret requests rejected in tests.
- [x] **T17** MCP Streamable HTTP endpoint (`/mcp`) in the same process using the official SDK: DNS-rebinding protection, authorized local client access (per T01), server instructions text (§7 Layer 1). Client connect/disconnect never starts or stops the app, UI or browsers.
  Done when: Claude Code (or SDK client in tests) connects, disconnects and reconnects while the app keeps running.
- [x] **T18** Session tools: `browser_open(sessionId, profileId, url?)`, `browser_list()`, `browser_close(sessionId)` with compact structured output and no secrets.
  Done when: integration tests via an MCP client pass.
- [x] **T19** Navigation and action tools, each exactly one operation through scheduler + gate with explicit `sessionId`: `browser_navigate` (domain policy enforced), `browser_click`, `browser_fill`, `browser_press_key`, `browser_select_option`, `browser_hover`, `browser_scroll`. Semantic locators (role/name, label, test ID) preferred; no multi-action batches, no JS execution tool.
  Done when: each tool tested against the fixture app; disallowed domain rejected.
- [x] **T20** `browser_snapshot`: ARIA-snapshot-based, scoped (page or component), bounded output with explicit truncation/continuation; optional element references scoped to session+page, invalidated after relevant page changes, cross-session/stale refs rejected.
  Done when: tests cover scoping, truncation indicator, stale and cross-session rejection.
- [x] **T21** `browser_wait_for` and `browser_assert` using Playwright auto-waiting/assertions with bounded, configurable timeouts; assertion results are distinct from action success.
  Done when: pass and fail assertions return correct structured results.
- [x] **T22** Evidence tools: `browser_screenshot` (stored in run artifacts, returns relative path, not base64 by default), `browser_console_logs`, `browser_network_errors` (sanitized, bounded, on demand), `browser_upload_file` (approved directory only).
  Done when: artifacts written in the run dir; upload outside approved dir rejected.
- [x] **T23** Structured error model and compact response policy across all tools: status, essential result, state changes, actionable error; no echoed inputs, full snapshots or long logs.
  Done when: contract tests assert response shapes for success, blocked and error cases.
- [x] **T24** `.mcp.json` pointing to the running local HTTP endpoint (no spawn), plus README section: start app, connect agent, disconnect, stop app.
  Done when: a person connects Claude Code, which lists the tools and drives one navigate + snapshot (manual check).

## M4 — JavaScript dialogs (§5, §6)

- [x] **T25** Dialog listeners installed before page actions (including new pages), preventing default auto-dismissal; triggering operation suspended with exclusive pending-operation reservation (not a queue lock); compact `DIALOG_PENDING` result (dialog ID, session/page, type, bounded message, safe prompt default, triggering operation ID/status).
  Done when: `alert`, `confirm`, `prompt`, `beforeunload` each return DIALOG_PENDING promptly in tests.
- [x] **T26** `browser_handle_dialog` (accept/dismiss, optional prompt text) validated against the exact current dialog ID; awaits/reconciles the original operation and any follow-up dialog; dialog metadata assertions without touching the blocked page; only dialog-related and run-control operations admitted while pending.
  Done when: accept, dismiss, prompt text, consecutive dialogs, stale dialog ID and unrelated-action rejection tested; no deadlock with pause/step/stop.

## M5 — Runs, persistence, UI, skill and end-to-end core (§6, §7, §9, §11 Phase 4–5)

- [x] **T27** Run store (`src/server/runs/`): suites and runs with stable IDs, per-run artifact directory `test-runs/<timestamp>-<slug>-<runId>/` with `plan.md`, `run.json`, `steps.jsonl`, `screenshots/`, `logs/`, optional `traces/`; collision-safe names; incremental durable writes.
  Done when: crash-mid-run test keeps all evidence written so far.
- [x] **T28** Persisted ordered event stream as single source of truth (sequence numbers, timestamps, run/case/step/session/tab IDs, actor, type, status, sanitized content, evidence links); every tool call and browser action recorded with expected/actual and duration.
  Done when: events replay in order without loss or duplication.
- [x] **T29** Run-coordination MCP tools: `test_run_start`, `test_run_list`, `test_run_attach`, `test_run_status`, `test_run_event`, `test_run_wait_for_resume` (bounded, cancellable, outside the browser queue), `test_run_finish`; scoped/paginated reads of plan, progress and evidence; browser tools require a validated run ID.
  Done when: integration tests cover start → events → finish and paginated reads.
- [x] **T30** Single-agent attachment: explicit attach/detach, bounded attachment lease, stale attachment rejection, at most one executing run; switching runs suspends the previous one; detach/lease expiry stops admission, settles/reconciles in-flight action and persists the run as interrupted/resumable with browsers kept open.
  Done when: tests cover agent replacement, stale attach, disconnect during a mutation.
- [x] **T31** Resumption and restart recovery: rebuild suite/run list and checkpoints from disk after restart; uncertain operations recorded and require reconciliation; no automatic replay of possibly completed actions; terminal runs not reopened.
  Done when: restart test resumes a selected unfinished run without duplicating completed steps.
- [x] **T32** Human instructions and notes: instructions with stable IDs and queued/delivered/acknowledged states, required acknowledgment before resumed mutations; notes attached to an event or timeline position (annotations, not commands).
  Done when: unacknowledged instruction blocks mutation in tests.
- [x] **T33** HTTP API + SSE: run list/detail, timeline with reconnect from last sequence, controls (Pause, Resume, Step, Stop, Approve plan, Add Note, Instruct Agent, manual intervention), run-scoped artifact serving only.
  Done when: API tests incl. SSE reconnect/replay and CSRF rejection pass.
- [x] **T34** React UI (`src/ui/`): Test Suites list → suite run history → run detail (plan with approval, cases, live timeline, evidence, controls). All untrusted text escaped; no active HTML from Markdown. No dashboard or charts.
  Done when: UI tests pass and UI stays responsive during a long browser operation.
- [x] **T35** Plan approval workflow: plan revisions stored, approval/adjustment in the run UI, execution blocked until approved in interactive mode; REPLAN_REQUIRED on material changes.
  Done when: unapproved plan blocks browser mutations.
- [x] **T36** Manual intervention + reconciliation: after confirmed PAUSED humans act in the browser; on resume/step stale refs invalidated and re-observation required; intervention recorded; failed assertions never converted to pass, retests recorded separately.
  Done when: integration test covers the full pause → manual change → resume flow.
- [x] **T37** Report generation from persisted events: `report.md` (scope, strategies, environment, case IDs, actual ordered steps, expected vs observed, counts, defects with repro steps, notes, instructions, interventions, plan revisions, cleanup, relative evidence links), optional JSON report; planned-but-unexecuted steps separated; no reruns.
  Done when: report generated from a recorded fixture run matches its events.
- [x] **T38** Skill source tree: extract §14 file bodies into `resources/skills/browser-testing/` exactly; reconcile provisional tool names and arguments with the implemented schemas; bump version only per T01 rules.
  Done when: every manifest file exists and tool names match the server.
- [x] **T39** `get_testing_skill(mode)`: `bundle` (bootstrap instructions, version, bundle ID, manifest with byte lengths + SHA-256 from actual bytes, unique BEGIN/END FILE markers, completion marker) and `version` modes; explicit failure instead of silent truncation; verify size limits in Claude Code.
  Done when: bundle round-trips byte-exact through a reference parser.
  Note: the 1.0.0 bundle is 38.8 KB (≈10k tokens), below Claude Code's default 25k-token MCP output limit; confirming it in a real Claude Code client is a manual check (`docs/manual-testing.md`).
- [x] **T40** Skill install/update validation: test initial install into `.claude/skills/browser-testing`, same-version no-op, upgrade, truncated/invalid bundle rejection, path/traversal/duplicate rejection, preservation of locally modified files, rollback; Claude Code recognizes the installed skill.
  Done when: all scenarios executed and documented.
- [x] **T41** Layer 3 templates and docs: `CLAUDE.md` template and example environment config (URLs, environments, auth procedure, roles/profiles, business rules, test data, allowed domains, permitted/prohibited operations, evidence rules); example testing prompts; authentication and execution workflow docs.
  Done when: templates validate against the config schema.
- [x] **T42** Single-session end-to-end validation with real Claude Code, run by a person (`docs/manual-testing.md`): manual login in a visible Chrome, agent plans, gets approval, tests step by step, handles a dialog, records evidence, pauses/resumes, finishes, generates report.
  Done when: run artifacts committed as an example (sanitized) and results documented.
- [x] **T43** Token-efficiency measurement: measure UTF-8 request/response bytes and estimated tokens per call and per run for representative workflows; document results and remove unnecessary repeated content.
  Done when: measurement report in `docs/` and identified reductions applied.

## M6 — Multi-session support (§4, §6, §12 multi-session criteria)

- [x] **T44** Extend `BrowserSessionManager` to multiple named sessions (`requester`, `approver`, `admin`, …) with own profile + context each, configurable maximum, role labels; closing one session leaves others operational.
- [x] **T45** `browser_switch(sessionId)` logical targeting independent of desktop focus; explicit session targeting required for state-changing operations in multi-user runs; per-session element refs with cross-session rejection.
- [x] **T46** Session/role/tab attribution in events, screenshots, assertions and reports; persistence of session/profile associations per run; reopen required profiles after restart where authorized and revalidate state.
- [x] **T47** Multi-session integration tests: isolation of storage, switching, profile locking, lifecycle cleanup, concurrent tool calls across sessions with correct routing.
- [x] **T48** Multi-user end-to-end validation (requester → approver → requester) with two visible, manually authenticated Chrome windows; persistence across graceful restart where the identity provider allows.

## M7 — Native window focus, best effort (§6)

- [x] **T49** `WindowFocusManager` interface and `browser_focus(sessionId)` using `page.bringToFront()`; configurable non-blocking auto-focus on switch.
- [x] **T50** Windows adapter (Koffi candidate): exact native window identity mapping (never PID alone), restore if minimized, `SetForegroundWindow`, verify via `GetForegroundWindow`, refuse ambiguous windows.
- [x] **T51** macOS adapter: Accessibility `AXRaise` + app activation with permission check; verify focused window where possible.
- [ ] **T52** Verify focus behavior on ordinary Windows and macOS machines; document platform limitations. _(Prepared: `examples/focus-check/focus-check.mjs` and `docs/window-focus.md`. Still open: running it on a Windows and a macOS machine.)_

## M8 — Hardening (§11 Phase 6, §12, §13)

- [x] **T53** Concurrency and race suite: concurrent MCP + HTTP requests, pause/step/stop vs queued and in-flight operations, no overlapping mutations, UI responsiveness.
- [x] **T54** Dialog hardening: unexpected dialogs, consecutive dialogs, manual resolution in the browser, stale dialog refs, pause/step/stop and agent reconnect during a pending dialog; original action never replayed; no deadlock.
- [x] **T55** Recovery: browser crash/closed window, controlled context recovery after uncertain state, agent disconnect/lease expiry during action, replacement client, explicit shutdown and restart with unfinished runs.
- [x] **T56** Security review and tests: loopback-only binding, Host/Origin/DNS-rebinding, cross-site requests, artifact path confinement, redaction in logs/reports, no secrets over HTTP, page content treated as untrusted.
- [x] **T57** Optional Playwright traces and video recording per run (configurable, stored in run artifacts).
- [ ] **T58** Cross-platform verification on Windows and macOS (persistence, recovery, run control).
- [x] **T59** Complete documentation: README (install, start/stop, connect agent, config, troubleshooting), decisions, assumptions, unresolved dependencies, corporate approval requirements.
- [x] **T60** Acceptance checklist: walk every §12 criterion (core and multi-session), record evidence for each, list anything not met.

## M9 — Corporate deployment preparation (later; §3, §8)

- [ ] **T61** Inspect corporate Node/npm conventions; configure scoped registries via `.npmrc`/env without secrets; proxy and certificate support without disabling TLS validation.
- [ ] **T62** Validate SDK, Playwright, React, Vite and Koffi against corporate approval; verify Chrome channel, SSO/profile and native permission restrictions; report blockers rather than bypassing them.

---

## Review notes (found while deriving tasks)

- **R1 — Result status mismatch.** §9 lists `PASS, FAIL, BLOCKED, NOT TESTED`; the skill (§14 evidence-reporting.md) uses `PASS, FAIL, BLOCKED, SKIPPED, NOT_RUN`, and §6/§9 report counts mention "skipped". Pick one set in T01 and align plan, contracts and skill.
- **R2 — MCP client authorization unspecified.** §8 requires "authorized local MCP access" but no mechanism is defined. A per-instance bearer token passed through `.mcp.json` headers is a likely option; decide in T01. *Revised: the server is a local tool and has no authentication; loopback binding and Host/Origin checks remain (D2).*
- **R3 — Tab ID vs deferred tab management.** Logs/reports require tab IDs (§7, §9) while general tab management is deferred (§4, §6). Treat tab/page ID as optional, defaulting to the primary page, until extended.
- **R4 — Provisional names.** Run-coordination tool names in §6 and the skill are provisional; T38 must reconcile the skill text with the final schemas before the bundle is built.
- **R5 — Environment for validation.** Real-Chrome, manual SSO/MFA and Windows/macOS focus validation (T42, T48, T50–T52, T58) need a machine with Google Chrome and a desktop; the current Linux container has Node/npm but no Chrome installed.
- **R6 — Cross-plan links.** Plans 002 and 003 link to each other through external chatgpt.com URLs; replace with relative links to the files in `plans/`.
