import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { ToolResultSchema } from "../../src/shared/tools.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

/** Cross-tool response policy (§6): envelope, compactness, no echoed inputs, actionable errors. */
describe("tool response contract", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const s = { sessionId: "default" };
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("advertises browser tools with descriptions and no script-execution tool", async () => {
    const { tools } = await c.client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["browser_open", "browser_list", "browser_close", "browser_navigate", "browser_click", "browser_fill", "browser_press_key", "browser_select_option", "browser_hover", "browser_scroll", "browser_snapshot", "browser_wait_for", "browser_assert", "browser_screenshot", "browser_console_logs", "browser_network_errors", "browser_upload_file"]) expect(names).toContain(n);
    expect(names.some((n) => /eval|script|execute|run_code/.test(n))).toBe(false);
    for (const t of tools) expect(t.description!.length).toBeLessThan(400);
  });

  it("every result is a compact envelope without echoed inputs", async () => {
    const secretValue = "VerySpecificValue-98765";
    const calls: [string, Record<string, unknown>][] = [
      ["browser_open", { ...s, profileId: "default", url: `${fx.url}form.html` }],
      ["browser_list", {}],
      ["browser_fill", { ...s, target: { label: "Name" }, value: secretValue }],
      ["browser_click", { ...s, target: { role: "button", name: "Submit" } }],
      ["browser_assert", { ...s, check: "visible", target: { role: "alert" } }],
      ["browser_wait_for", { ...s, check: "title", expected: "Fixture Form" }],
      ["browser_screenshot", s],
      ["browser_console_logs", s],
      ["browser_network_errors", s],
      ["browser_click", { ...s, target: { role: "button", name: "Missing" } }],
      ["browser_click", { sessionId: "ghost", target: { text: "x" } }],
      ["browser_navigate", { ...s, url: "https://not-allowed.example/" }],
    ];
    for (const [name, args] of calls) {
      const r = await c.call(name, args);
      expect(ToolResultSchema.safeParse(r).success, `${name}: ${JSON.stringify(r)}`).toBe(true);
      const text = JSON.stringify(r);
      expect(text.length, name).toBeLessThan(1200);
      expect(text).not.toContain(secretValue);
      expect(text).not.toMatch(/Call log|\n\s+at /);
      if (r.status !== "OK") expect(r.error ?? r.reason, `${name} needs an actionable error`).toBeTruthy();
      if (name !== "browser_list" && r.status !== "BLOCKED") expect(r.op ?? r.code).toBeTruthy();
    }
  });
});
