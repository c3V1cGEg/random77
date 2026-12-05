import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { TargetSchema } from "../../src/server/browser/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("container-scoped targets", () => {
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

  it("validates within", () => {
    expect(TargetSchema.safeParse({ role: "button", name: "Approve", within: { role: "row", hasText: "ORD-22" } }).success).toBe(true);
    expect(TargetSchema.safeParse({ ref: "s1e3", within: { role: "row" } }).success).toBe(false);
    expect(TargetSchema.safeParse({ role: "button", within: { hasText: "x" } }).success).toBe(false);
    expect(TargetSchema.safeParse({ role: "button", within: { role: "row", nth: 1 } }).success).toBe(false);
  });

  it("acts on the element inside the container that contains a value", async () => {
    const target = { role: "button", name: "Approve", within: { role: "row", hasText: "ORD-22" } };
    expect((await c.call("browser_click", { ...s, target })).status).toBe("OK");
    const a = await c.call("browser_assert", { ...s, check: "text", target: { role: "cell", name: "approved" }, expected: "approved" });
    expect(a.passed).toBe(true);
    const row = await c.call("browser_assert", { ...s, check: "text", target: { role: "row", name: /ORD-22/.source }, expected: "approved" });
    expect(row.passed).toBe(true);
    const intent = app.runs.store.events(c.run).filter((e) => e.tool === "browser_click").pop()?.data?.intent as Record<string, unknown>;
    expect(intent).toMatchObject({ target });
    expect(intent.targetIssue).toBeUndefined();
  });

  it("refuses a container that matches several elements", async () => {
    // "ORD-1" is also part of "ORD-10".
    const r = await c.call("browser_click", { ...s, target: { role: "button", name: "Approve", within: { role: "row", hasText: "ORD-1" } } });
    expect(r).toMatchObject({ status: "ERROR", code: "AMBIGUOUS_TARGET" });
    expect(r.hint).toContain("hasText");
    const plain = await c.call("browser_click", { ...s, target: { role: "button", name: "Approve" } });
    expect(plain).toMatchObject({ status: "ERROR", code: "AMBIGUOUS_TARGET" });
    expect(plain.hint).toContain("within");
  });
});
