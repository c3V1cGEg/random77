# Tool response policy

Every MCP tool answers with one compact JSON object, the result envelope (`src/shared/tools.ts`). A run-time guard (`toCallResult`) checks each result against that schema and enforces a size limit.

| Field | Meaning |
|---|---|
| `status` | `OK`, `FAILED` (an assertion did not hold), `ERROR` (tool, browser or validation problem), `BLOCKED` (run control or policy; no side effects), `DIALOG_PENDING`, `TIMEOUT`, or `UNCERTAIN` (the effect of a mutation is unknown) |
| `op` | Operation ID, for correlating with the run timeline |
| `reason` | Why the result is `BLOCKED`: `PAUSED`, `STOPPED`, `POLICY`, `DIALOG_PENDING`, … |
| `code` | A machine-readable error code: `STALE_REF`, `CROSS_SESSION_REF`, `AMBIGUOUS_TARGET`, `UNKNOWN_SESSION`, `PAGE_CLOSED`, `INVALID_ARGS`, … |
| `error` | One line, redacted, at most about 400 characters, with no Playwright call logs or stacks |
| `hint` | The next action the agent should take |

The essential result follows these fields: `url` and `title` only when they changed, `newPages`, `passed`, `expected`/`actual`, `path`, `entries`, or `snapshot`.

Rules:
- Inputs are never echoed. In particular, filled values never appear in results or summaries.
- URLs are shown without their query string or fragment.
- Snapshots and logs are bounded and paginated (`cursor`, `since`, `limit`). Screenshots are returned as relative paths, not base64.
- Action success is not an assertion verdict. Requirements are verified with `browser_assert`, which returns `FAILED` with expected and actual values.
- A mutation that exceeds the operation timeout returns `UNCERTAIN`. The agent must inspect the page before mutating again.
