# Token efficiency

This doc covers how much model context the browser-testing server costs per call and per run, and what was reduced. Sizes are UTF-8 bytes. Token figures are estimates (bytes / 3.6 for this mix of JSON and English), except where they come from the API usage of a real run.

## How to measure

- **Scripted workflow:** `tests/integration/token-usage.test.ts` runs a representative single-session workflow against the fixture site. It covers plan, approval, open, snapshot, fill, click, assert, screenshot, a confirm dialog, reading events, finish and report. For each call it records the bytes the model sees: the argument JSON plus the result text. Through a metered `fetch` it also records the JSON-RPC bytes on the wire. The test enforces budgets on every run. Run it with `TOKEN_REPORT=out.md npx vitest run tests/integration/token-usage.test.ts` to write the table.
- **Real client:** `node examples/e2e/transcript-stats.mjs <session.jsonl>` reads a Claude Code session transcript. It reports the bytes per tool and the session's API token usage.

## Where the tokens go in a real run

This is the end-to-end run in `docs/e2e-validation.md`: Claude Code 2.1.332, 3 turns, 7 cases.

| Item | Size |
|---|---|
| Model requests | 78 |
| Cache-read input | 4.59 M tokens, about 59k per request |
| Baseline context at the first request (Claude Code system prompt and tools) | about 23k tokens |
| Output (the agent's own messages and tool arguments) | 21.7k tokens |
| All tool results | 41 KB, about 11k tokens |
| Snapshots | 17.1 KB (12 calls, average 1.4 KB, largest 2.8 KB) |
| Skill reference files the agent read with `cat` | 11 KB |
| `SKILL.md` | 6.7 KB |
| `test_run_read` | 3.1 KB |
| `test_run_attach` + `test_run_status` | 2.4 KB |
| Each action, assert or event call | 25–140 B |

In an agent loop, a result stays in the context for every later request. A result read at request *k* of *n* therefore costs about its size × (*n* − *k*) in cache reads. The single results are small. What adds up are the large items that arrive early and are re-read many times: tool schemas, the skill text and snapshots. The reductions target those.

Claude Code can load MCP tool schemas on demand (tool search). Clients that load every schema up front pay for all of `tools/list` in every request. The server therefore keeps the list small itself, for all clients.

## Reductions applied

| Change | Before | After |
|---|---|---|
| **Target role as a validated string** instead of a 70-value enum. The enum was repeated in the schema of each of the 11 browser tools that take a target. Unknown roles are still rejected (`unknown ARIA role`). | `tools/list` 40.3 KB (≈ 11.2k tokens); `browser_click` 2.24 KB | `tools/list` 33.1 KB (≈ 9.2k tokens); `browser_click` 1.6 KB |
| **Shorter shared parameter descriptions** (`run`, `sessionId`), repeated in about 20 tools | included above | included above |
| **Compact snapshots:** `[cursor=pointer]` removed; no refs on containers (generic, rowgroup, paragraph, list) or table cells and headers. Those are targeted by role + name, since a cell's name is its text. A hidden ref is not registered, so it cannot be used by accident either. | the 12 snapshots of the real run: 17.1 KB | 13.6 KB (−21%) |
| **Tool sets:** the server lists only the core tools of an ordinary test run. The groups `replay`, `diagnostics`, `input`, `windows`, `skill`, `knowledge` and `api` are listed after `tools_enable` in that MCP session (`notifications/tools/list_changed`), or from the start with the config `mcp.toolsets`. A new group costs one line in the `tools_enable` description. A hidden tool is not a permission: every call goes through the same checks. | 39 tools listed: 44.9 KB | core, 25 tools: 15.5 KB; all 40 tools: 21.5 KB |
| **Compact listed schemas:** the list leaves out keywords that only constrain values (`pattern`, lengths, ranges, `additionalProperties: false`, `$schema`). The server still validates every call against the full schema and names the wrong field. | included above | included above |
| **Short listed form of large shared fields** (`.meta({ listAs })`): the element target is one line instead of its object schema in each of the 9 core tools that take one, and the event-type filter of `test_run_read` is a string list instead of a 36-value enum. | `browser_click` 1.15 KB | 0.55 KB |
| **Shorter server instructions:** rules that the tool descriptions already state are not repeated. | 2.6 KB | 1.5 KB |
| **Compact event view in `test_run_read`:** no timestamps, page IDs, durations, raw data, `actor: "agent"` or `status: "OK"` (the summary already ends with the status). The operation ID is kept for UNCERTAIN results, which need reconciliation. `full: true` returns everything, and `steps.jsonl` is unchanged. | 20 events: 4.8 KB | 2.8 KB (−42%) |

Scripted workflow after the changes (`token-usage.test.ts`): 22 calls, 1.9 KB of arguments, 5.9 KB of results (≈ 2.2k tokens; 8.0 KB before). Most calls cost 25–130 B. The snapshot of the form page is 0.6 KB. The largest single result is the event read.

Budgets enforced by the test:
- every result under 1 KB, except an event read, which must stay under 3.2 KB;
- the whole workflow under 6.5 KB;
- `tools/list` of the core under 16.5 KB, and no single tool schema over 1.8 KB (`toolsets.test.ts` also limits all tools to 31 KB and each group to 4.5 KB; with the `api` group, 51 tools measure 29.6 KB; the `api` group has its own limit of 9 KB). Before the tool sets, the limit was for all tools. History: 34 KB; 35 KB with `browser_focus` (about 0.5 KB). The replay recording annotations then added about 6 KB: container-scoped targets (`target.within`, about 0.3 KB in each of the 11 tools that take a target), the `input` annotation of `browser_fill` and `browser_select_option`, and `browser_capture`. Measured after them: 41.3 KB (≈ 11.5k tokens) for 32 tools; the largest is `browser_assert` with 2.57 KB. The four scenario tools (`scenario_record`, `scenario_list`, `scenario_get`, `scenario_revise`) added about 1.9 KB: 43.2 KB (≈ 12k tokens) for 36 tools. The read-only `scenario_preflight` added about 1 KB: 44.2 KB (≈ 12.3k tokens) for 37 tools, close to the limit of 44.5 KB. Adaptive replay then added `replay_failures` and `replay_propose_repair` (about 0.97 KB with minimal descriptions). A review shortened the five longest descriptions (`get_testing_skill`, `scenario_preflight`, `test_run_report`, `scenario_record`, `browser_capture`) by about 0.3 KB: 44.9 KB (≈ 12.5k tokens) for 39 tools, and the limit became 45.5 KB.
- server instructions under 1.6 KB.

## Considered and not changed

- **Snapshot escaping:** the snapshot is YAML inside a JSON string, so `\n` and `\"` are escaped. This costs about 5% of the snapshot bytes. Putting the snapshot in a separate text block would break the "one JSON result" contract the skill and clients rely on.
- **`test_run_status` / `test_run_attach`:** about 400–800 B each. The fields (lifecycle, control, plan state, counts, outstanding cases, sessions, run folder, UI link, resume hint) are what an agent needs to resume safely. Agents call them a few times per run.
- **Skill reference files:** the agent read the same five reference files twice, once in each of two turns (11 KB). The skill already tells agents to load a reference only when it is relevant. Shortening the skill text needs a new skill version (installed copies of the same version are not updated). That is left for a later skill release.
- **Scoped snapshots:** the skill and the truncation hint already steer agents to `target`-scoped snapshots. In the real run the agent used a scoped snapshot (`scope table`) for later checks.
