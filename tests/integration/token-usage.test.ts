import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { startTestApp } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

/**
 * Token-efficiency measurement (docs/token-efficiency.md). Runs a representative single-session
 * workflow and records, per call, the UTF-8 bytes the model sees (arguments JSON + result text) and
 * the bytes on the wire (JSON-RPC requests and responses). Budgets guard against regressions; set
 * TOKEN_REPORT=<file.md> to write the table.
 */
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
/** Rough estimate for English/JSON text with Claude's tokenizer; the doc compares it with real usage. */
const tokens = (b: number) => Math.round(b / 3.6);

interface Row {
  tool: string;
  argBytes: number;
  resultBytes: number;
}

describe("token usage of a representative workflow", () => {
  let app: App;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let client: Client;
  let transport: StreamableHTTPClientTransport;
  const wire = { sent: 0, received: 0 };
  const rows: Row[] = [];
  let toolsBytes = 0;
  let perTool: [string, number][] = [];
  let instructionsBytes = 0;

  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[]).find((c) => c.type === "text")?.text ?? "";
    rows.push({ tool: name, argBytes: bytes(JSON.stringify(args)), resultBytes: bytes(text) });
    if (!text.startsWith("{")) throw new Error(`${name}: ${text}`);
    return JSON.parse(text) as Record<string, any>;
  };

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    const metered: typeof fetch = async (input, init) => {
      if (typeof init?.body === "string") wire.sent += bytes(init.body);
      const res = await fetch(input, init);
      // Count POST responses (JSON or a finite SSE stream); the standalone GET stream stays open.
      if (init?.method === "POST") wire.received += (await res.clone().arrayBuffer()).byteLength;
      return res;
    };
    transport = new StreamableHTTPClientTransport(new URL(app.mcpUrl), { fetch: metered, requestInit: { headers: { Authorization: `Bearer ${app.mcpToken}` } } });
    client = new Client({ name: "token-meter", version: "1.0.0" });
    await client.connect(transport);
    const { tools } = await client.listTools();
    perTool = tools.map((t) => [t.name, bytes(JSON.stringify(t))] as [string, number]).sort((a, b) => b[1] - a[1]);
    toolsBytes = perTool.reduce((s, [, b]) => s + b, 0);
    instructionsBytes = bytes(client.getInstructions() ?? "");
  });

  afterAll(async () => {
    await transport.terminateSession().catch(() => {});
    await client.close();
    await app.shutdown();
    await fx.close();
  });

  it("stays within the per-call and per-run budgets", async () => {
    const s = { sessionId: "default" };
    const { run } = await call("test_run_start", { name: "Form validation and delete confirmation", suite: "Fixture", mode: "interactive" });
    const r = { run, ...s };
    await call("test_run_event", {
      run,
      type: "plan",
      plan: "# Plan\n- TC-01 Name is required\n- TC-02 Delete asks for confirmation; dismiss keeps the record",
      cases: [{ id: "TC-01", title: "Name is required" }, { id: "TC-02", title: "Delete confirmation" }],
    });
    app.runs.decidePlan(run, "approve", 1);
    await call("test_run_status", { run });
    await call("browser_open", { ...r, profileId: "default", url: `${fx.url}form.html` });
    await call("browser_snapshot", r);
    await call("test_run_event", { run, type: "case_start", caseId: "TC-01", title: "Name is required" });
    await call("browser_click", { ...r, target: { role: "button", name: "Submit" } });
    await call("browser_assert", { ...r, check: "text", target: { role: "alert" }, expected: "Name is required" });
    await call("browser_fill", { ...r, target: { label: "Name" }, value: "QA name" });
    await call("browser_fill", { ...r, target: { label: "Amount" }, value: "5" });
    await call("browser_click", { ...r, target: { role: "button", name: "Submit" } });
    await call("browser_screenshot", { ...r, name: "TC-01-final" });
    await call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "PASS", summary: "error shown without a name" });
    await call("browser_navigate", { ...r, url: `${fx.url}dialogs.html` });
    await call("test_run_event", { run, type: "case_start", caseId: "TC-02", title: "Delete confirmation" });
    const click = await call("browser_click", { ...r, target: { role: "button", name: "Confirm" } });
    await call("browser_handle_dialog", { run, dialogId: click.dialog, action: "dismiss" });
    await call("browser_assert", { ...r, check: "text", target: { testId: "out" }, expected: "cancelled" });
    await call("test_run_event", { run, type: "case_result", caseId: "TC-02", result: "PASS", summary: "dismiss keeps the record" });
    await call("test_run_read", { run, what: "events", limit: 20 });
    await call("test_run_finish", { run, outcome: "2 passed" });
    await call("test_run_report", { run });

    const results = rows.reduce((t, x) => t + x.resultBytes, 0);
    const args = rows.reduce((t, x) => t + x.argBytes, 0);
    if (process.env.TOKEN_REPORT) {
      const L = [
        `| Call | Args B | Result B | ≈ tokens |`,
        `|---|---:|---:|---:|`,
        ...rows.map((x) => `| ${x.tool} | ${x.argBytes} | ${x.resultBytes} | ${tokens(x.argBytes + x.resultBytes)} |`),
        `| **${rows.length} calls** | **${args}** | **${results}** | **${tokens(args + results)}** |`,
        "",
        `Wire bytes (JSON-RPC, POST): sent ${wire.sent}, received ${wire.received}.`,
        `tools/list: ${toolsBytes} B (≈ ${tokens(toolsBytes)} tokens) for ${perTool.length} tools; largest ${perTool.slice(0, 3).map(([n, b]) => `${n} ${b} B`).join(", ")}.`,
        `Server instructions: ${instructionsBytes} B.`,
      ];
      fs.mkdirSync(path.dirname(path.resolve(process.env.TOKEN_REPORT)), { recursive: true });
      fs.writeFileSync(process.env.TOKEN_REPORT, `${L.join("\n")}\n`);
    }

    // Budgets: the measured values (docs/token-efficiency.md) plus headroom.
    const over = rows.filter((x) => x.resultBytes > (x.tool === "test_run_read" ? 3_200 : 1_000));
    expect(over, JSON.stringify(over)).toEqual([]);
    expect(results).toBeLessThan(6_500);
    expect(toolsBytes).toBeLessThan(45_500);
    expect(perTool[0]![1]).toBeLessThan(2_600);
    expect(instructionsBytes).toBeLessThan(2_600);
    expect(wire.received).toBeLessThan(results * 2 + toolsBytes + 6_000);
  });
});
