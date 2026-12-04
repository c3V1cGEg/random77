#!/usr/bin/env node
// Per-tool size statistics from a Claude Code session transcript
// (~/.claude/projects/<project>/<session>.jsonl): UTF-8 bytes of tool arguments and of the tool
// results the model saw, plus the API token usage of the session. Used for docs/token-efficiency.md.
//
//   node examples/e2e/transcript-stats.mjs <session.jsonl>
import fs from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: transcript-stats.mjs <session.jsonl>");
  process.exit(2);
}
const bytes = (s) => Buffer.byteLength(s, "utf8");
const uses = new Map();
const seen = new Set();
const stats = new Map();
const usage = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, requests: 0 };
const seenMessages = new Set();

for (const line of fs.readFileSync(file, "utf8").split("\n")) {
  if (!line.trim()) continue;
  const m = JSON.parse(line);
  const msg = m.message ?? {};
  // Streaming writes one line per content block with the same message id and usage: count once.
  if (m.type === "assistant" && msg.usage && !seenMessages.has(msg.id)) {
    seenMessages.add(msg.id);
    usage.requests++;
    for (const k of Object.keys(usage)) if (k !== "requests") usage[k] += msg.usage[k] ?? 0;
  }
  if (!Array.isArray(msg.content)) continue;
  for (const b of msg.content) {
    if (b.type === "tool_use") uses.set(b.id, { name: b.name.replace(/^mcp__[^_]+(?:-[^_]+)*__/, ""), args: bytes(JSON.stringify(b.input)) });
    else if (b.type === "tool_result" && !seen.has(b.tool_use_id)) {
      seen.add(b.tool_use_id);
      const u = uses.get(b.tool_use_id) ?? { name: "?", args: 0 };
      const text = typeof b.content === "string" ? b.content : (b.content ?? []).map((c) => c.text ?? "").join("");
      const s = stats.get(u.name) ?? { calls: 0, args: 0, result: 0, max: 0 };
      s.calls++;
      s.args += u.args;
      s.result += bytes(text);
      s.max = Math.max(s.max, bytes(text));
      stats.set(u.name, s);
    }
  }
}

const rows = [...stats].sort((a, b) => b[1].result - a[1].result);
console.log("| Tool | Calls | Args B | Results B | Avg result B | Max result B |\n|---|---:|---:|---:|---:|---:|");
for (const [n, s] of rows) console.log(`| ${n} | ${s.calls} | ${s.args} | ${s.result} | ${Math.round(s.result / s.calls)} | ${s.max} |`);
const t = rows.reduce((a, [, s]) => ({ calls: a.calls + s.calls, args: a.args + s.args, result: a.result + s.result }), { calls: 0, args: 0, result: 0 });
console.log(`| **total** | **${t.calls}** | **${t.args}** | **${t.result}** | | |`);
console.log(`\nAPI usage: ${usage.requests} model requests; input ${usage.input_tokens}, cache write ${usage.cache_creation_input_tokens}, cache read ${usage.cache_read_input_tokens}, output ${usage.output_tokens} tokens.`);
