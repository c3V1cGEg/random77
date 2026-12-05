import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { extractValue } from "../../src/server/mcp/tools/capture.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("extractValue", () => {
  it("extracts with one group and validates the type", () => {
    expect(extractValue("Order ORD-17 created", "(ORD-\\d+)", "id")).toEqual({ value: "ORD-17" });
    expect(extractValue("Total: 42 items", "(\\d+)", "integer")).toEqual({ value: "42" });
    expect(extractValue("Total: many", "(\\d+)", "integer")).toEqual({ error: "pattern did not match" });
    expect(extractValue("a b c", undefined, "id")).toEqual({ error: "value is not a valid id" });
    expect(() => extractValue("x", "(a)(b)", "string")).toThrow(/one capture group/);
    expect(() => extractValue("x", "(", "string")).toThrow(/invalid pattern/);
  });
});

describe("recording annotations", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const s = { sessionId: "default" };
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}orders.html` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });
  const last = (type: string) => app.runs.store.events(c.run, { types: [type] }).pop()!;

  it("captures a value into a run variable and records a capture event", async () => {
    const r = await c.call("browser_capture", { ...s, name: "orderId", source: "text", target: { role: "cell", name: "ORD-22" }, pattern: "(ORD-\\d+)", type: "id" });
    expect(r).toMatchObject({ status: "OK", name: "orderId", value: "ORD-22" });
    const ev = last("capture");
    expect(ev).toMatchObject({ status: "OK", tool: "browser_capture", data: { capture: { name: "orderId", value: "ORD-22", type: "id" } } });
    expect(ev.data!.intent).toMatchObject({ tool: "browser_capture", target: { role: "cell", name: "ORD-22" }, args: { name: "orderId", source: "text", type: "id" } });
    const url = await c.call("browser_capture", { ...s, name: "page", source: "url", pattern: "/(\\w+)\\.html" });
    expect(url).toMatchObject({ status: "OK", value: "orders" });
    expect((await c.call("test_run_read", { run: c.run, what: "variables" })).variables).toEqual({ orderId: "ORD-22", page: "orders" });
  });

  it("reports a capture that does not match as FAILED without storing a variable", async () => {
    const r = await c.call("browser_capture", { ...s, name: "missing", source: "text", target: { role: "cell", name: "ORD-22" }, type: "integer" });
    expect(r).toMatchObject({ status: "FAILED", error: "value is not a valid integer", actual: "ORD-22" });
    expect(last("capture").data?.capture).toBeUndefined();
    expect(app.runs.variables(c.run)).not.toHaveProperty("missing");
    expect((await c.call("browser_capture", { ...s, name: "x", source: "text" })).code).toBe("INVALID_ARGS");
    expect((await c.call("browser_capture", { ...s, name: "x", source: "url", pattern: "(a)(b)" })).code).toBe("INVALID_ARGS");
  });

  it("records the kind of an entered value", async () => {
    await c.call("browser_navigate", { ...s, url: `${fx.url}intent.html` });
    expect((await c.call("browser_fill", { ...s, target: { label: "User" }, value: "acme", input: { kind: "param", name: "customer" } })).status).toBe("OK");
    expect(last("action").data!.intent).toMatchObject({ args: { value: "acme", input: { kind: "param", name: "customer" } } });
    expect((await c.call("browser_fill", { ...s, target: { placeholder: "Search orders" }, value: "ORD-22", input: { kind: "var", name: "orderId" } })).status).toBe("OK");
    expect(last("action").data!.intent).toMatchObject({ args: { value: "ORD-22", input: { kind: "var", name: "orderId" } } });
    expect((await c.call("browser_fill", { ...s, target: { label: "User" }, value: "Req 123", input: { kind: "generated", rule: "text" } })).status).toBe("OK");
    expect((await c.call("browser_fill", { ...s, target: { label: "User" }, value: "not-stored-1", input: { kind: "secret", name: "APP_USER" } })).status).toBe("OK");
    expect(last("action").data!.intent).toMatchObject({ args: { value: "[REDACTED]", redacted: true, input: { kind: "secret", name: "APP_USER" } } });
    // Unknown variable and incomplete annotations are refused before anything is typed.
    expect(await c.call("browser_fill", { ...s, target: { label: "User" }, value: "x", input: { kind: "var", name: "nope" } })).toMatchObject({ status: "ERROR", code: "INVALID_ARGS" });
    expect((await c.call("browser_fill", { ...s, target: { label: "User" }, value: "x", input: { kind: "param" } })).status).toBe("ERROR");
    expect((await c.call("browser_fill", { ...s, target: { label: "User" }, value: "x", input: { kind: "generated" } })).status).toBe("ERROR");
    const text = readFileSync(path.join(app.runs.store.runDir(c.run), "steps.jsonl"), "utf8");
    expect(text).not.toContain("not-stored-1");
  });

  it("records a manual checkpoint with the expected state", async () => {
    const r = await c.call("test_run_event", { run: c.run, type: "checkpoint", summary: "Sign in as the approver", expected: "The header shows the approver's name", sessionId: "default" });
    expect(r).toMatchObject({ status: "OK", next: expect.stringContaining("browser_wait_for") });
    expect(last("checkpoint")).toMatchObject({
      actor: "agent",
      sessionId: "default",
      expected: "The header shows the approver's name",
      data: { checkpoint: { instruction: "Sign in as the approver", expectedState: "The header shows the approver's name", sessionId: "default" } },
    });
    expect((await c.call("test_run_event", { run: c.run, type: "checkpoint", summary: "Sign in" })).code).toBe("INVALID_ARGS");
  });
});
