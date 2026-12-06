import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { compactSchema, TOOLSET_NAMES, TOOLSETS } from "../../src/server/mcp/toolsets.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";

const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x), "utf8");

/**
 * The tool list an agent loads is the core; optional groups are listed per MCP session on request.
 * Budgets keep the cost of every request bounded as tools are added (docs/token-efficiency.md).
 */
describe("toolsets", () => {
  let app: App;
  let agent: TestClient;
  beforeAll(async () => {
    app = await startTestApp();
    agent = await connectClient(app, { run: false, toolsets: false });
  });
  afterAll(async () => {
    await agent?.close();
    await app?.shutdown();
  });

  it("list the core only at first; optional tools are refused until enabled", async () => {
    const names = (await agent.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("tools_enable");
    expect(names).toContain("browser_click");
    for (const s of TOOLSET_NAMES) for (const t of TOOLSETS[s].tools) expect(names).not.toContain(t);
    const r = await agent.client.callTool({ name: "scenario_list", arguments: {} }).catch((e: Error) => ({ isError: true, content: [{ type: "text", text: e.message }] }));
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("disabled");
  });

  it("are enabled per session and notify the client; other sessions keep the core", async () => {
    let changed = 0;
    agent.client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changed++);
    const r = await agent.call("tools_enable", { toolsets: ["replay"] });
    expect(r).toMatchObject({ status: "OK", added: [...TOOLSETS.replay.tools], enabled: ["replay"] });
    await expect.poll(() => changed).toBeGreaterThan(0);
    expect((await agent.client.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining([...TOOLSETS.replay.tools]));
    expect((await agent.call("scenario_list", {})).status).toBe("OK");
    expect(await agent.call("tools_enable", { toolsets: ["replay"] })).toMatchObject({ status: "OK", added: [] });
    expect(await agent.call("tools_enable", { toolsets: ["everything"] })).toMatchObject({ status: "ERROR" });

    const other = await connectClient(app, { run: false, toolsets: false });
    expect((await other.client.listTools()).tools.map((t) => t.name)).not.toContain("scenario_list");
    // "all" enables every group, as in the configuration.
    expect(await other.call("tools_enable", { toolsets: ["all"] })).toMatchObject({ status: "OK", enabled: TOOLSET_NAMES });
    expect((await other.client.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(TOOLSET_NAMES.flatMap((s) => [...TOOLSETS[s].tools])));
    await other.close();
  });

  it("let the user decide who signs in: no text forbids the agent to type credentials", async () => {
    const fill = (await agent.client.listTools()).tools.find((t) => t.name === "browser_fill")!;
    const texts = [fill.description ?? "", agent.client.getInstructions() ?? ""];
    for (const t of texts) expect(t).not.toMatch(/never (request, )?type|logins are manual|sign-in is manual/i);
    expect(agent.client.getInstructions()).toContain("Sign in as the user's instructions say");
  });

  it("can all be listed from the start by configuration", async () => {
    // The config accepts every group name.
    expect(() => testConfig({ mcp: { toolsets: [...TOOLSET_NAMES] } })).not.toThrow();
    const all = await startTestApp(testConfig({ mcp: { toolsets: ["all"] } }));
    const c = await connectClient(all, { run: false, toolsets: false });
    const names = (await c.client.listTools()).tools.map((t) => t.name);
    for (const s of TOOLSET_NAMES) expect(names).toEqual(expect.arrayContaining([...TOOLSETS[s].tools]));
    await c.close();
    await all.shutdown();
  });

  it("list compact schemas: validation-only keywords are left to the server, which still enforces them", async () => {
    const { tools } = await agent.client.listTools();
    // Schema keywords, not argument names (browser_capture has an argument called pattern).
    const keywords = new Set<string>();
    const walk = (n: unknown): void => {
      if (!n || typeof n !== "object") return;
      for (const [k, v] of Object.entries(n)) {
        if (k === "properties") Object.values(v as object).forEach(walk);
        else {
          keywords.add(k === "additionalProperties" && v === false ? "additionalProperties:false" : k);
          walk(v);
        }
      }
    };
    tools.forEach((t) => walk(t.inputSchema));
    for (const k of ["pattern", "maxLength", "minLength", "minimum", "maximum", "additionalProperties:false", "$schema"]) expect(keywords).not.toContain(k);
    expect((tools.find((t) => t.name === "browser_capture")!.inputSchema.properties as Record<string, unknown>).pattern).toEqual({ type: "string" });
    const click = tools.find((t) => t.name === "browser_click")!;
    expect(click.inputSchema.required).toEqual(expect.arrayContaining(["run", "sessionId", "target"]));
    // A large shared field is listed as its short form; the marker itself is not listed.
    expect((click.inputSchema.properties as Record<string, unknown>).target).toEqual({ type: "object", description: expect.stringContaining("{testId}") });
    expect(JSON.stringify(tools)).not.toContain("listAs");
    expect(compactSchema({ type: "object", properties: { pattern: { type: "string", pattern: "x" } }, additionalProperties: false })).toEqual({ type: "object", properties: { pattern: { type: "string" } } });
    // The listed form drops patterns, ranges and strictness; the server still refuses what breaks them.
    expect(await agent.call("test_run_status", { run: "not-a-run" })).toMatchObject({ status: "ERROR" });
    expect(await agent.call("test_run_list", { limit: 1_000_000 })).toMatchObject({ status: "ERROR" });
    expect(await agent.call("browser_click", { run: "r_aaaaaaaa", sessionId: "main", target: { role: "button", css: "#x" } })).toMatchObject({ status: "ERROR" });
  });

  it("stay within their token budgets", async () => {
    const c = await connectClient(app, { run: false, toolsets: false });
    const core = (await c.client.listTools()).tools;
    const coreBytes = bytes(core);
    const sizes: Record<string, number> = {};
    let before = core.map((t) => t.name);
    for (const s of TOOLSET_NAMES) {
      await c.call("tools_enable", { toolsets: [s] });
      const now = (await c.client.listTools()).tools;
      sizes[s] = bytes(now.filter((t) => !before.includes(t.name)));
      before = now.map((t) => t.name);
    }
    const allBytes = bytes((await c.client.listTools()).tools);
    await c.close();
    // Measured: core 15.5 KB (25 tools), all 21.5 KB (40 tools); before toolsets and compact schemas, all 39 tools were 44.9 KB.
    // With the knowledge toolset and rule IDs on cases, assertions and defects: core 15.9 KB, all 23.2 KB (43 tools).
    expect(coreBytes).toBeLessThan(16_500);
    // The api group is a tool family of its own (spec views, requests, auth, checks): its own limit.
    for (const s of TOOLSET_NAMES) expect(sizes[s], s).toBeLessThan(s === "api" ? 9_000 : 4_500);
    // With the api toolset (6 spec tools, 4.1 KB): all 27.3 KB (50 tools); with api_request, the api group is 4.7 KB and all tools 29.6 KB (51 tools).
    // The api toolset is listed only on request.
    // With api_assert and api_capture (server-side checks, sealed captures): the api group is 7.2 KB, all tools 32.2 KB (53 tools).
    expect(allBytes).toBeLessThan(33_000);
    if (process.env.TOKEN_REPORT) console.log(JSON.stringify({ coreBytes, coreTools: core.length, sizes, allBytes }));
  });
});
